import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("next/headers", () => ({ headers: async () => new Headers() }))
vi.mock("@/db/drizzle", async () => (await import("@/test/pglite")).createTestDb())

const ORIGIN = "http://localhost:5050"
const SECRET = "test-secret-test-secret-test-secret"

async function loadAuth(env: Record<string, string | undefined>) {
	vi.resetModules()
	vi.stubEnv("BETTER_AUTH_URL", ORIGIN)
	vi.stubEnv("BETTER_AUTH_SECRET", SECRET)
	vi.stubEnv("MODE", "")
	vi.stubEnv("NEXT_PUBLIC_MODE", "")
	for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
	return (await import("@/lib/auth")).auth
}

const localEnv = { MODE: "local", HOSTNAME: "127.0.0.1" }

function anonymousSignIn(auth: Awaited<ReturnType<typeof loadAuth>>, origin?: string) {
	const headers = new Headers({ "content-type": "application/json" })
	if (origin) headers.set("origin", origin)
	return auth.handler(
		new Request(`${ORIGIN}/api/auth/sign-in/anonymous`, { method: "POST", headers, body: "{}" }),
	)
}

function sessionCookie(res: Response) {
	const raw = res.headers.getSetCookie().find((c) => c.startsWith("mathom.session_token="))
	if (!raw) throw new Error("no session cookie")
	return raw.split(";")[0]
}

afterEach(() => {
	vi.unstubAllEnvs()
	vi.restoreAllMocks()
})

describe("BETTER_AUTH_SECRET", () => {
	it.each([
		["missing", undefined],
		["the compose default", "changeme"],
		["too short", "a".repeat(31)],
	])("refuses to start when %s", async (_, secret) => {
		await expect(loadAuth({ BETTER_AUTH_SECRET: secret })).rejects.toThrow(/BETTER_AUTH_SECRET/)
	})

	it("starts with a 32+ character secret", async () => {
		await expect(loadAuth({ BETTER_AUTH_SECRET: "b".repeat(32) })).resolves.toBeDefined()
	})
})

describe("local anonymous sign-in", () => {
	it("sets the session cookie without returning the token in the body", async () => {
		const auth = await loadAuth(localEnv)
		const res = await anonymousSignIn(auth, ORIGIN)
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body.token).toBeUndefined()
		expect(body.user.email).toBe("local@anonymous.dev")
		expect(sessionCookie(res)).toMatch(/^mathom\.session_token=.+/)
	})

	it("rejects requests without an Origin header", async () => {
		const auth = await loadAuth(localEnv)
		const res = await anonymousSignIn(auth)
		expect(res.status).toBe(403)
		expect(res.headers.getSetCookie()).toHaveLength(0)
	})

	it("rejects cross-origin requests", async () => {
		const auth = await loadAuth(localEnv)
		const res = await anonymousSignIn(auth, "http://evil.example")
		expect(res.status).toBe(403)
		expect(res.headers.getSetCookie()).toHaveLength(0)
	})

	it.each([["0.0.0.0"], ["192.168.1.10"], [undefined]])(
		"refuses to load when HOSTNAME is %s",
		async (hostname) => {
			await expect(loadAuth({ MODE: "local", HOSTNAME: hostname })).rejects.toThrow(/loopback/)
		},
	)
})

describe("bearer tokens", () => {
	it("does not turn a session token in Authorization into a session", async () => {
		const auth = await loadAuth(localEnv)
		const cookie = sessionCookie(await anonymousSignIn(auth, ORIGIN))
		const token = decodeURIComponent(cookie.slice(cookie.indexOf("=") + 1))

		const withCookie = await auth.api.getSession({ headers: new Headers({ cookie }) })
		expect(withCookie?.user).toBeDefined()

		const withBearer = await auth.api.getSession({
			headers: new Headers({ authorization: `Bearer ${token}` }),
		})
		expect(withBearer).toBeNull()
	})
})

describe("magic link", () => {
	it("refuses to send outside local mode instead of logging the token", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {})
		const auth = await loadAuth({})
		await expect(
			auth.api.signInMagicLink({
				body: { email: "a@example.com", callbackURL: "/" },
				headers: new Headers({ origin: ORIGIN }),
			}),
		).rejects.toThrow(/email sender not configured/i)
		expect(log).not.toHaveBeenCalled()
	})

	it("logs the link in local mode", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {})
		const auth = await loadAuth(localEnv)
		await auth.api.signInMagicLink({
			body: { email: "a@example.com", callbackURL: "/" },
			headers: new Headers({ origin: ORIGIN }),
		})
		expect(log).toHaveBeenCalledWith(expect.stringContaining("/api/auth/magic-link/verify"))
	})
})
