import { defaultKeyHasher } from "@better-auth/api-key"
import { eq } from "drizzle-orm"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"

let requestHeaders = new Headers()

vi.mock("next/headers", () => ({ headers: async () => requestHeaders }))

vi.mock("@/db/drizzle", async () => (await import("@/test/pglite")).createTestDb())

vi.stubEnv("MATHOM_RUNTIME", "docker")
vi.stubEnv("MATHOM_RUNTIME_URL", "http://runtime.test")

const { db } = await import("@/db/drizzle")
const { auth } = await import("@/lib/auth")
const { apiKeys, instances, users } = await import("@/db/schema")
const { POST } = await import("./route")

let cliKey: string
let userId: string
const realFetch = globalThis.fetch

beforeAll(async () => {
	const [user] = await db
		.insert(users)
		.values({ name: "t", email: "t@example.com", emailVerified: true })
		.returning()
	userId = user.id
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

const keyRow = async (key: string) =>
	db.query.apiKeys.findFirst({ where: eq(apiKeys.key, await defaultKeyHasher(key)) })

const instanceById = async (id: string) =>
	(await db.select().from(instances).where(eq(instances.id, id)))[0]

const runtimeUri = "http://localhost:9090/mcp/instance_01jz0000000000000000000000"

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
		// podrift /run accepts only the instance's own enabled "instance" key
		const instance = await instanceById(json.id)
		const headers = new Headers(calls[0].init.headers)
		expect(headers.get("x-api-key")).toBe(instance.apiKey)
		expect(headers.get("x-api-key")).not.toBe(cliKey)
		const row = await keyRow(instance.apiKey!)
		expect(row?.configId).toBe("instance")
		expect(row?.enabled).toBe(true)
		expect(row?.userId).toBe(instance.userId)
	})

	// podrift collects container logs itself, so the key only authorizes /run
	it("creates the instance key under the instance config with no permissions", async () => {
		stubRuntime(200, { url: runtimeUri })
		const { id } = await (await runFromMcx(cliKey)).json()
		const instance = await instanceById(id)
		const row = await keyRow(instance.apiKey!)
		expect(row?.configId).toBe("instance")
		expect(row?.userId).toBe(instance.userId)
		expect(row?.permissions).toBeNull()
	})

	it("does not accept the container key as a user session", async () => {
		stubRuntime(200, { url: runtimeUri })
		const { id } = await (await runFromMcx(cliKey)).json()
		const instance = await instanceById(id)
		const res = await runFromMcx(instance.apiKey!)
		expect(res.status).toBe(401)
	})

	it("rotates a legacy default-config container key on the next run", async () => {
		const legacy = await auth.api.createApiKey({
			body: { name: "system", userId, permissions: { logs: ["create"] } },
		})
		const [instance] = await db
			.insert(instances)
			.values({
				userId,
				runtime: "",
				name: "legacy-server",
				cmd: "npx",
				args: [],
				slug: "",
				status: "pending",
				apiKey: legacy.key,
			})
			.returning()

		const calls = stubRuntime(200, { url: runtimeUri })
		const body = JSON.stringify({ name: "legacy-server", args: [] })
		requestHeaders = new Headers({
			"content-type": "application/json",
			"content-length": String(body.length),
			"x-api-key": cliKey,
		})
		const res = await POST(
			new Request("http://localhost/api/v1/instances/run", {
				method: "POST",
				headers: requestHeaders,
				body,
			}),
		)
		expect(res.status).toBe(200)
		expect((await res.json()).id).toBe(instance.id)

		const updated = await instanceById(instance.id)
		expect(updated.apiKey).not.toBe(legacy.key)
		expect((await keyRow(updated.apiKey!))?.configId).toBe("instance")
		expect(await keyRow(legacy.key)).toBeUndefined()
		// rotated before podrift /run is called
		expect(new Headers(calls[0].init.headers).get("x-api-key")).toBe(updated.apiKey)
	})

	it("rotates a disabled instance key before calling the runtime", async () => {
		stubRuntime(200, { url: runtimeUri })
		const { id } = await (await runFromMcx(cliKey)).json()
		const before = await instanceById(id)
		await db
			.update(apiKeys)
			.set({ enabled: null })
			.where(eq(apiKeys.key, await defaultKeyHasher(before.apiKey!)))

		const calls = stubRuntime(200, { url: runtimeUri })
		expect((await runFromMcx(cliKey)).status).toBe(200)
		const after = await instanceById(id)
		expect(after.apiKey).not.toBe(before.apiKey)
		expect((await keyRow(after.apiKey!))?.enabled).toBe(true)
		expect(new Headers(calls[0].init.headers).get("x-api-key")).toBe(after.apiKey)
	})

	it("fails when the runtime rejects the run request", async () => {
		stubRuntime(400, { error: "json: cannot unmarshal string" })
		const res = await runFromMcx(cliKey)
		expect(res.status).toBe(500)
	})
})
