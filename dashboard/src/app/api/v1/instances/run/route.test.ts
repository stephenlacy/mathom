import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"

let requestHeaders = new Headers()

vi.mock("next/headers", () => ({ headers: async () => requestHeaders }))

vi.mock("@/db/drizzle", async () => {
	const { PGlite } = await import("@electric-sql/pglite")
	const { drizzle } = await import("drizzle-orm/pglite")
	const { migrate } = await import("drizzle-orm/pglite/migrator")
	const schema = await import("@/db/schema")
	const db = drizzle(new PGlite(), { schema })
	await migrate(db, { migrationsFolder: "migrations" })
	return { db }
})

vi.stubEnv("MATHOM_RUNTIME", "docker")
vi.stubEnv("MATHOM_RUNTIME_URL", "http://runtime.test")

const { db } = await import("@/db/drizzle")
const { auth } = await import("@/lib/auth")
const { users } = await import("@/db/schema")
const { POST } = await import("./route")

let cliKey: string
const realFetch = globalThis.fetch

beforeAll(async () => {
	const [user] = await db
		.insert(users)
		.values({ name: "t", email: "t@example.com", emailVerified: true })
		.returning()
	// same call as cli-verification/[code]/complete
	const created = await auth.api.createApiKey({
		body: { name: "cli", userId: user.id, expiresIn: 60 * 60 * 24 * 90 },
	})
	cliKey = created.key
})

afterEach(() => {
	globalThis.fetch = realFetch
})

// mcx api.ts request shape
const runFromMcx = (key: string) => {
	const body = JSON.stringify({ name: "@modelcontextprotocol/server-everything", args: ["-y"] })
	requestHeaders = new Headers({
		"content-type": "application/json",
		"content-length": String(body.length),
		"x-api-key": key,
	})
	return POST(
		new Request("http://localhost/api/v1/instances/run", {
			method: "POST",
			headers: requestHeaders,
			body,
		}),
	)
}

const stubRuntime = (status: number, payload: unknown) => {
	const calls: { url: string; init: RequestInit }[] = []
	globalThis.fetch = (async (url: string, init: RequestInit) => {
		calls.push({ url, init })
		return new Response(JSON.stringify(payload), { status })
	}) as typeof fetch
	return calls
}

describe("POST /api/v1/instances/run", () => {
	it("rejects requests without a valid x-api-key", async () => {
		const res = await runFromMcx("x".repeat(64))
		expect(res.status).toBe(401)
	})

	it("authenticates the mcx x-api-key and returns the podrift uri", async () => {
		const uri = "http://localhost:9090/mcp/instance_01jz0000000000000000000000"
		const calls = stubRuntime(200, { url: uri, uri, id: "instance_01jz0000000000000000000000" })
		const res = await runFromMcx(cliKey)
		expect(res.status).toBe(200)
		const json = await res.json()
		expect(json.uri).toBe(uri)
		expect(json.id).toMatch(/^instances_/)

		expect(calls[0].url).toBe("http://runtime.test/run")
		const sent = JSON.parse(String(calls[0].init.body))
		expect(sent.id).toBe(json.id)
		const headers = new Headers(calls[0].init.headers)
		expect(headers.get("x-api-key")).toBe(sent.apiKey)
	})

	it("fails when the runtime rejects the run request", async () => {
		stubRuntime(400, { error: "json: cannot unmarshal string" })
		const res = await runFromMcx(cliKey)
		expect(res.status).toBe(500)
	})
})
