import { existsSync } from "node:fs"
import { TypeID } from "typeid-js"
import { beforeAll, describe, expect, it, vi } from "vitest"

let requestHeaders = new Headers()

vi.mock("next/headers", () => ({ headers: async () => requestHeaders }))
vi.mock("@/db/drizzle", async () => (await import("@/test/pglite")).createTestDb())

const { db } = await import("@/db/drizzle")
const { instances, users } = await import("@/db/schema")
const { GET } = await import("./route")

let podriftInstanceId: string

beforeAll(async () => {
	const [user] = await db
		.insert(users)
		.values({ name: "t", email: "t@example.com", emailVerified: true })
		.returning()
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
		})
		.returning()
	podriftInstanceId = TypeID.fromUUID(
		"instance",
		TypeID.fromString(instance.id).toUUID(),
	).toString()
})

// podrift writes instance_logs itself; containers have no route or credentials to post logs
it("has no log ingestion endpoint", async () => {
	expect("POST" in (await import("./route"))).toBe(false)
	expect(existsSync(new URL("./stream/route.ts", import.meta.url))).toBe(false)
})

describe("GET /api/v1/instances/[instanceId]/logs", () => {
	it("answers an invalid x-api-key with 401, not 500", async () => {
		requestHeaders = new Headers({ "x-api-key": "not-a-real-key" })
		const res = await GET(
			new Request(`http://localhost/api/v1/instances/${podriftInstanceId}/logs`),
			{
				params: Promise.resolve({ instanceId: podriftInstanceId }),
			},
		)
		expect(res.status).toBe(401)
	})
})
