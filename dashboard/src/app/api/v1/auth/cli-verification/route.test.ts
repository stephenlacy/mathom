import { eq } from "drizzle-orm"
import { NextRequest } from "next/server"
import { beforeAll, describe, expect, it, vi } from "vitest"

let requestHeaders = new Headers()

vi.mock("next/headers", () => ({ headers: async () => requestHeaders }))
vi.mock("@/db/drizzle", async () => (await import("@/test/pglite")).createTestDb())

const { db } = await import("@/db/drizzle")
const { auth } = await import("@/lib/auth")
const { apiKeys, cliVerifications, users } = await import("@/db/schema")
const createRoute = await import("./route")
const statusRoute = await import("./[code]/route")
const completeRoute = await import("./[code]/complete/route")
const tokenRoute = await import("./[code]/token/route")

const BASE = "http://localhost:5050/api/v1/auth/cli-verification"
let browserKey: string
let ipCounter = 0
const nextIp = () => `10.1.0.${++ipCounter}`

beforeAll(async () => {
	const [user] = await db
		.insert(users)
		.values({ name: "t", email: "t@example.com", emailVerified: true })
		.returning()
	// stands in for the browser session cookie
	browserKey = (await auth.api.createApiKey({ body: { name: "browser", userId: user.id } })).key
})

const params = (code: string) => ({ params: Promise.resolve({ code }) })

const create = async (ip = nextIp(), body: unknown = {}) => {
	requestHeaders = new Headers({ "content-type": "application/json", "x-forwarded-for": ip })
	return createRoute.POST(
		new NextRequest(BASE, { method: "POST", headers: requestHeaders, body: JSON.stringify(body) }),
	)
}

const status = (code: string, signedIn = true) => {
	requestHeaders = new Headers(signedIn ? { "x-api-key": browserKey } : {})
	return statusRoute.GET(
		new NextRequest(`${BASE}/${code}`, { headers: requestHeaders }),
		params(code),
	)
}

const complete = (code: string) => {
	requestHeaders = new Headers({ "x-api-key": browserKey })
	return completeRoute.POST(
		new NextRequest(`${BASE}/${code}/complete`, { method: "POST", headers: requestHeaders }),
		params(code),
	)
}

const poll = (code: string, deviceSecret: string, ip = "10.2.0.1") => {
	requestHeaders = new Headers({ "content-type": "application/json", "x-forwarded-for": ip })
	return tokenRoute.POST(
		new NextRequest(`${BASE}/${code}/token`, {
			method: "POST",
			headers: requestHeaders,
			body: JSON.stringify({ deviceSecret }),
		}),
		params(code),
	)
}

const start = async () => (await (await create()).json()) as { code: string; deviceSecret: string }

const userKeyCount = async () => (await db.select().from(apiKeys)).length

describe("CLI device flow", () => {
	it("generates the code and device secret server-side", async () => {
		const res = await create(nextIp(), { code: "AAAAAA" })
		expect(res.status).toBe(201)
		const body = await res.json()
		expect(body.code).not.toBe("AAAAAA")
		expect(body.code).toMatch(/^[A-Z0-9]{8}$/)
		expect(body.deviceSecret.length).toBeGreaterThanOrEqual(32)
		const [row] = await db
			.select()
			.from(cliVerifications)
			.where(eq(cliVerifications.code, body.code))
		expect(JSON.stringify(row)).not.toContain(body.deviceSecret)
	})

	it("requires a session for the browser status check", async () => {
		const { code } = await start()
		expect((await status(code, false)).status).toBe(401)
		expect((await status(code)).status).toBe(200)
	})

	it("never returns the token from the status check", async () => {
		const { code } = await start()
		expect((await complete(code)).status).toBe(200)
		const res = await status(code)
		expect(JSON.stringify(await res.json())).not.toMatch(/accessToken/)
	})

	it("polling requires the device secret", async () => {
		const { code } = await start()
		await complete(code)
		expect((await poll(code, "wrong-secret")).status).toBe(401)
	})

	it("reports pending until the browser completes", async () => {
		const { code, deviceSecret } = await start()
		const res = await poll(code, deviceSecret)
		expect(res.status).toBe(202)
		expect(await res.json()).toEqual({ status: "pending" })
	})

	it("returns the token exactly once and deletes the row", async () => {
		const { code, deviceSecret } = await start()
		await complete(code)
		const first = await poll(code, deviceSecret)
		expect(first.status).toBe(200)
		const { accessToken } = await first.json()
		expect(accessToken).toBeTruthy()
		expect((await poll(code, deviceSecret)).status).toBe(404)
		const rows = await db.select().from(cliVerifications).where(eq(cliVerifications.code, code))
		expect(rows).toHaveLength(0)
	})

	it("rejects completing an already completed code without issuing another key", async () => {
		const { code } = await start()
		await complete(code)
		const before = await userKeyCount()
		expect((await complete(code)).status).toBe(409)
		expect(await userKeyCount()).toBe(before)
	})

	it("rejects completing an expired code", async () => {
		const { code } = await start()
		await db
			.update(cliVerifications)
			.set({ expiresAt: new Date(Date.now() - 1000) })
			.where(eq(cliVerifications.code, code))
		expect((await complete(code)).status).toBe(404)
	})

	it("purges expired rows", async () => {
		const { code } = await start()
		await db
			.update(cliVerifications)
			.set({ expiresAt: new Date(Date.now() - 1000) })
			.where(eq(cliVerifications.code, code))
		await start()
		const rows = await db.select().from(cliVerifications).where(eq(cliVerifications.code, code))
		expect(rows).toHaveLength(0)
	})

	it("rate limits creation per client", async () => {
		const ip = nextIp()
		const statuses: number[] = []
		for (let i = 0; i < 12; i++) statuses.push((await create(ip)).status)
		expect(statuses.slice(0, 10).every((s) => s === 201)).toBe(true)
		expect(statuses.at(-1)).toBe(429)
	})

	it("rate limits polling per code", async () => {
		const { code, deviceSecret } = await start()
		let last = 0
		for (let i = 0; i < 50; i++) last = (await poll(code, deviceSecret, nextIp())).status
		expect(last).toBe(429)
	})
})
