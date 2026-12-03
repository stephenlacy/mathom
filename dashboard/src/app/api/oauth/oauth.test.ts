import { createHash } from "node:crypto"
import { eq } from "drizzle-orm"
import { NextRequest } from "next/server"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

let requestHeaders = new Headers()
let currentSession: { session: { id: string }; user: { id: string } } | null = null

vi.mock("next/headers", () => ({ headers: async () => requestHeaders }))
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: async () => currentSession } } }))

vi.mock("@/db/drizzle", async () => {
	const { PGlite } = await import("@electric-sql/pglite")
	const { drizzle } = await import("drizzle-orm/pglite")
	const { migrate } = await import("drizzle-orm/pglite/migrator")
	const schema = await import("@/db/schema")
	const db = drizzle(new PGlite(), { schema })
	await migrate(db, { migrationsFolder: "migrations" })
	return { db }
})

const { db } = await import("@/db/drizzle")
const { users, oauthClients, oauthGrants } = await import("@/db/schema")
const helpers = await import("@/lib/oauth/helpers")
const authorizeRoute = await import("./authorize/route")
const tokenRoute = await import("./token/route")
const registerRoute = await import("./register/route")
const clientRoute = await import("./clients/[clientId]/route")
const { default: AuthorizePage } = await import("@/app/(auth)/oauth/authorize/page")

const ORIGIN = "http://localhost:5050"
const REDIRECT = "https://client.example/cb"
const OTHER_REDIRECT = "https://client.example/other"
const VERIFIER = "v".repeat(64)
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url")

let userId: string
let ipCounter = 0

const sha256hex = (s: string) => createHash("sha256").update(s).digest("hex")

async function register(body: unknown, ip = `10.0.0.${++ipCounter}`) {
	return registerRoute.POST(
		new NextRequest(`${ORIGIN}/api/oauth/register`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-forwarded-for": ip },
			body: JSON.stringify(body),
		}),
	)
}

async function newClient(extra: Record<string, unknown> = {}) {
	const res = await register({
		redirect_uris: [REDIRECT, OTHER_REDIRECT],
		client_name: "c",
		...extra,
	})
	expect(res.status).toBe(201)
	return (await res.json()) as { client_id: string; client_secret?: string }
}

function authParams(clientId: string, over: Record<string, string | undefined> = {}) {
	const p: Record<string, string | undefined> = {
		response_type: "code",
		client_id: clientId,
		redirect_uri: REDIRECT,
		scope: "mcp",
		state: "st",
		code_challenge: CHALLENGE,
		code_challenge_method: "S256",
		...over,
	}
	const out: Record<string, string> = {}
	for (const [k, v] of Object.entries(p)) if (v !== undefined) out[k] = v
	return out
}

function getAuthorize(params: Record<string, string>) {
	return authorizeRoute.GET(
		new NextRequest(`${ORIGIN}/api/oauth/authorize?${new URLSearchParams(params)}`),
	)
}

function postAuthorize(fields: Record<string, string>, origin: string | null = ORIGIN) {
	const headers: Record<string, string> = {
		"content-type": "application/x-www-form-urlencoded",
		host: "localhost:5050",
	}
	if (origin) headers.origin = origin
	return authorizeRoute.POST(
		new NextRequest(`${ORIGIN}/api/oauth/authorize`, {
			method: "POST",
			headers,
			body: new URLSearchParams(fields).toString(),
		}),
	)
}

function consentToken(params: Record<string, string>) {
	return helpers.createConsentToken(currentSession!.session.id, {
		responseType: params.response_type,
		clientId: params.client_id,
		redirectUri: params.redirect_uri,
		scope: (params.scope ?? "").split(" ").filter(Boolean),
		state: params.state ?? "",
		codeChallenge: params.code_challenge,
		codeChallengeMethod: params.code_challenge_method,
	})
}

async function approve(params: Record<string, string>) {
	const res = await postAuthorize({
		...params,
		csrf_token: consentToken(params),
		decision: "approve",
	})
	const loc = new URL(res.headers.get("location")!)
	return loc.searchParams.get("code")!
}

function exchange(fields: Record<string, string>, basic?: string) {
	const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" }
	if (basic) headers.authorization = `Basic ${basic}`
	return tokenRoute.POST(
		new NextRequest(`${ORIGIN}/api/oauth/token`, {
			method: "POST",
			headers,
			body: new URLSearchParams(fields).toString(),
		}),
	)
}

async function publicClientCode(redirectUri = REDIRECT) {
	const c = await newClient({ token_endpoint_auth_method: "none" })
	const { redirectTo } = await helpers.completeAuthorization({
		request: {
			responseType: "code",
			clientId: c.client_id,
			redirectUri,
			scope: ["mcp"],
			state: "",
			codeChallenge: CHALLENGE,
			codeChallengeMethod: "S256",
		},
		userId,
		metadata: {},
		scope: ["mcp"],
		props: {},
	})
	return { clientId: c.client_id, code: new URL(redirectTo).searchParams.get("code")! }
}

const codeFields = (clientId: string, code: string, over: Record<string, string> = {}) => ({
	grant_type: "authorization_code",
	client_id: clientId,
	code,
	redirect_uri: REDIRECT,
	code_verifier: VERIFIER,
	...over,
})

beforeAll(async () => {
	const [u] = await db
		.insert(users)
		.values({ name: "u", email: "u@example.com", emailVerified: true })
		.returning()
	userId = u.id
})

beforeEach(() => {
	currentSession = { session: { id: "sess_1" }, user: { id: userId } }
	requestHeaders = new Headers()
})

describe("C3 authorization requires explicit consent", () => {
	it("GET /api/oauth/authorize with a session does not issue a code", async () => {
		const c = await newClient()
		const res = await getAuthorize(authParams(c.client_id))
		const loc = res.headers.get("location") ?? ""
		expect(new URL(loc, ORIGIN).searchParams.get("code")).toBeNull()
	})

	it("POST approve without a valid csrf token is rejected", async () => {
		const c = await newClient()
		const res = await postAuthorize({ ...authParams(c.client_id), decision: "approve" })
		expect(res.status).toBe(403)
		expect(res.headers.get("location")).toBeNull()
	})

	it("POST approve with a csrf token for different params is rejected", async () => {
		const c = await newClient()
		const params = authParams(c.client_id)
		const token = consentToken({ ...params, state: "other" })
		const res = await postAuthorize({ ...params, csrf_token: token, decision: "approve" })
		expect(res.status).toBe(403)
	})

	it("POST approve from a cross-site origin is rejected", async () => {
		const c = await newClient()
		const params = authParams(c.client_id)
		const fields = { ...params, csrf_token: consentToken(params), decision: "approve" }
		expect((await postAuthorize(fields, "https://evil.example")).status).toBe(403)
		expect((await postAuthorize(fields, null)).status).toBe(403)
	})

	it("POST approve from the consent form issues a code", async () => {
		const c = await newClient()
		const params = authParams(c.client_id)
		const res = await postAuthorize({
			...params,
			csrf_token: consentToken(params),
			decision: "approve",
		})
		expect(res.status).toBe(303)
		const loc = new URL(res.headers.get("location")!)
		expect(loc.origin + loc.pathname).toBe(REDIRECT)
		expect(loc.searchParams.get("code")).toBeTruthy()
		expect(loc.searchParams.get("state")).toBe("st")
	})

	it("consent page renders a form bound to a csrf token", async () => {
		const c = await newClient()
		const params = authParams(c.client_id)
		const el = (await AuthorizePage({ searchParams: Promise.resolve(params) })) as any
		expect(el.props.csrfToken).toBe(consentToken(params))
		expect(el.props.fields).toEqual(params)
	})

	it("rejects authorization requests without a PKCE challenge", async () => {
		const c = await newClient()
		const params = authParams(c.client_id, {
			code_challenge: undefined,
			code_challenge_method: undefined,
		})
		const res = await postAuthorize({
			...params,
			csrf_token: consentToken(params),
			decision: "approve",
		})
		const loc = new URL(res.headers.get("location")!)
		expect(loc.searchParams.get("code")).toBeNull()
		expect(loc.searchParams.get("error")).toBe("invalid_request")
	})

	it("rejects the plain PKCE method", async () => {
		const c = await newClient()
		const params = authParams(c.client_id, {
			code_challenge: VERIFIER,
			code_challenge_method: "plain",
		})
		const res = await postAuthorize({
			...params,
			csrf_token: consentToken(params),
			decision: "approve",
		})
		const loc = new URL(res.headers.get("location")!)
		expect(loc.searchParams.get("code")).toBeNull()
		expect(loc.searchParams.get("error")).toBe("invalid_request")
	})

	it("token exchange fails for a grant without a PKCE challenge", async () => {
		const c = await newClient({ token_endpoint_auth_method: "none" })
		const { redirectTo } = await helpers.completeAuthorization({
			request: {
				responseType: "code",
				clientId: c.client_id,
				redirectUri: REDIRECT,
				scope: [],
				state: "",
			},
			userId,
			metadata: {},
			scope: [],
			props: {},
		})
		const code = new URL(redirectTo).searchParams.get("code")!
		const res = await exchange(codeFields(c.client_id, code, { code_verifier: "" }))
		expect(res.status).toBe(400)
	})
})

describe("C3 dynamic client registration", () => {
	it.each([
		"http://evil.example/cb",
		"https://client.example/cb#frag",
		"javascript:alert(1)",
		"data:text/html,hi",
		"not a url",
	])("rejects redirect_uri %s", async (uri) => {
		const res = await register({ redirect_uris: [uri] })
		expect(res.status).toBe(400)
	})

	it.each([
		"https://client.example/cb",
		"http://localhost:3000/cb",
		"http://127.0.0.1:33418/cb",
		"http://[::1]/cb",
		"cursor://anysphere.cursor-retrieval/oauth/callback",
	])("accepts redirect_uri %s", async (uri) => {
		const res = await register({ redirect_uris: [uri] })
		expect(res.status).toBe(201)
	})

	it("rate limits registrations per client ip", async () => {
		const statuses: number[] = []
		for (let i = 0; i < 12; i++) {
			statuses.push((await register({ redirect_uris: [REDIRECT] }, "192.0.2.1")).status)
		}
		expect(statuses.slice(0, 10).every((s) => s === 201)).toBe(true)
		expect(statuses.at(-1)).toBe(429)
	})
})

describe("M1 client lookup", () => {
	it("returns only public fields using the route param", async () => {
		const c = await newClient({ logo_uri: "https://client.example/logo.png" })
		const res = await clientRoute.GET(
			new NextRequest(`${ORIGIN}/api/oauth/clients/${c.client_id}`),
			{
				params: Promise.resolve({ clientId: c.client_id }),
			},
		)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({
			client_id: c.client_id,
			client_name: "c",
			redirect_uris: [REDIRECT, OTHER_REDIRECT],
			logo_uri: "https://client.example/logo.png",
		})
	})
})

describe("M2 open redirects", () => {
	it("GET authorize with an unregistered redirect_uri renders an error instead of redirecting", async () => {
		const c = await newClient()
		const res = await getAuthorize(
			authParams(c.client_id, { redirect_uri: "https://evil.example/cb" }),
		)
		expect(res.status).toBe(400)
		expect(res.headers.get("location")).toBeNull()
	})

	it("GET authorize with an unknown client renders an error instead of redirecting", async () => {
		const res = await getAuthorize(authParams("nope", { redirect_uri: "https://evil.example/cb" }))
		expect(res.status).toBe(400)
		expect(res.headers.get("location")).toBeNull()
	})

	it("consent page with an unregistered redirect_uri offers no redirecting action", async () => {
		const c = await newClient()
		const params = authParams(c.client_id, { redirect_uri: "https://evil.example/cb" })
		const el = (await AuthorizePage({ searchParams: Promise.resolve(params) })) as any
		expect(el.props.denyAction).toBeUndefined()
		expect(el.props.csrfToken).toBeUndefined()
		expect(el.props.error).toBeTruthy()
	})

	it("deny redirects access_denied to the registered redirect_uri", async () => {
		const c = await newClient()
		const params = authParams(c.client_id)
		const res = await postAuthorize({
			...params,
			csrf_token: consentToken(params),
			decision: "deny",
		})
		expect(res.status).toBe(303)
		const loc = new URL(res.headers.get("location")!)
		expect(loc.origin + loc.pathname).toBe(REDIRECT)
		expect(loc.searchParams.get("error")).toBe("access_denied")
		expect(loc.searchParams.get("code")).toBeNull()
	})

	it("deny with an unregistered redirect_uri does not redirect", async () => {
		const c = await newClient()
		const params = authParams(c.client_id, { redirect_uri: "https://evil.example/cb" })
		const res = await postAuthorize({
			...params,
			csrf_token: consentToken(params),
			decision: "deny",
		})
		expect(res.status).toBe(400)
		expect(res.headers.get("location")).toBeNull()
	})
})

describe("M3 authorization code exchange", () => {
	it("issues tokens for a valid code", async () => {
		const { clientId, code } = await publicClientCode()
		const res = await exchange(codeFields(clientId, code))
		expect(res.status).toBe(200)
		expect((await res.json()).access_token).toBeTruthy()
	})

	it("rejects an expired code", async () => {
		const { clientId, code } = await publicClientCode()
		const grantId = code.split(":")[1]
		await db
			.update(oauthGrants)
			.set({ expiresAt: new Date(Date.now() - 1000) })
			.where(eq(oauthGrants.id, grantId))
		const res = await exchange(codeFields(clientId, code))
		expect(res.status).toBe(400)
	})

	it("redeems a code at most once under concurrency", async () => {
		const { clientId, code } = await publicClientCode()
		const results = await Promise.all(
			Array.from({ length: 5 }, () => exchange(codeFields(clientId, code))),
		)
		expect(results.filter((r) => r.status === 200)).toHaveLength(1)
	})

	it("requires the redirect_uri used in the authorization request", async () => {
		const a = await publicClientCode()
		expect(
			(await exchange(codeFields(a.clientId, a.code, { redirect_uri: OTHER_REDIRECT }))).status,
		).toBe(400)
		const b = await publicClientCode()
		const fields: Record<string, string> = codeFields(b.clientId, b.code)
		delete fields.redirect_uri
		expect((await exchange(fields)).status).toBe(400)
	})

	it("stores client secrets hashed and authenticates with them", async () => {
		const c = await newClient()
		expect(c.client_secret).toBeTruthy()
		const [row] = await db.select().from(oauthClients).where(eq(oauthClients.clientId, c.client_id))
		expect(row.clientSecret).toBe(sha256hex(c.client_secret!))

		const code = await approve(authParams(c.client_id))
		const fields: Record<string, string> = codeFields(c.client_id, code)
		const bad = await exchange(fields, btoa(`${c.client_id}:wrong`))
		expect(bad.status).toBe(400)
		const ok = await exchange(fields, btoa(`${c.client_id}:${c.client_secret}`))
		expect(ok.status).toBe(200)
	})
})

describe("Low client ownership", () => {
	it("authorize does not overwrite oauth_clients.user_id", async () => {
		const c = await newClient()
		await getAuthorize(authParams(c.client_id))
		const [row] = await db.select().from(oauthClients).where(eq(oauthClients.clientId, c.client_id))
		expect(row.userId).toBeNull()
	})
})
