import { eq } from "drizzle-orm"
import { TypeID } from "typeid-js"
import { beforeAll, describe, expect, it, vi } from "vitest"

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

const { db } = await import("@/db/drizzle")
const { auth } = await import("@/lib/auth")
const { instanceLogs, instances, users } = await import("@/db/schema")
const { POST } = await import("./route")

let instanceKey: string
// podrift builds LOG_URL with the "instance" typeid prefix
let podriftInstanceId: string

beforeAll(async () => {
	const [user] = await db
		.insert(users)
		.values({ name: "t", email: "t@example.com", emailVerified: true })
		.returning()

	// same call as the run route
	const created = await auth.api.createApiKey({
		body: { name: "system", userId: user.id, permissions: { logs: ["create"] } },
	})
	instanceKey = created.key

	const [instance] = await db
		.insert(instances)
		.values({
			userId: user.id,
			runtime: "",
			name: "srv",
			cmd: "npx",
			args: [],
			slug: "",
			status: "pending",
			apiKey: instanceKey,
		})
		.returning()
	podriftInstanceId = TypeID.fromUUID(
		"instance",
		TypeID.fromString(instance.id).toUUID(),
	).toString()
})

const postLog = (headers: Record<string, string>) => {
	requestHeaders = new Headers({ "content-type": "application/json", ...headers })
	const req = new Request(`http://localhost/api/v1/instances/${podriftInstanceId}/logs`, {
		method: "POST",
		headers: requestHeaders,
		body: JSON.stringify({ level: "info", message: "hello", logType: "mcp_stdout" }),
	})
	return POST(req, { params: Promise.resolve({ instanceId: podriftInstanceId }) })
}

describe("POST /api/v1/instances/[instanceId]/logs", () => {
	it("accepts the instance api key as a Bearer token", async () => {
		const res = await postLog({ authorization: `Bearer ${instanceKey}` })
		expect(res.status).toBe(200)
	})

	it("accepts the instance api key as x-api-key", async () => {
		const res = await postLog({ "x-api-key": instanceKey })
		expect(res.status).toBe(200)
	})

	it("rejects an unknown Bearer token", async () => {
		const res = await postLog({ authorization: `Bearer ${"x".repeat(64)}` })
		expect(res.status).toBe(401)
	})

	it("stored the accepted logs", async () => {
		const uuid = TypeID.fromString(podriftInstanceId).toUUID()
		const id = TypeID.fromUUID("instances", uuid).toString()
		const rows = await db.select().from(instanceLogs).where(eq(instanceLogs.instanceId, id))
		expect(rows).toHaveLength(2)
	})
})
