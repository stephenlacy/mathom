import { NextRequest } from "next/server"
import { beforeAll, describe, expect, it, vi } from "vitest"

vi.mock("@/db/drizzle", async () => (await import("@/test/pglite")).createTestDb())

const ORIGIN = "http://localhost:5050"
vi.stubEnv("BETTER_AUTH_URL", ORIGIN)
vi.stubEnv("MODE", "local")
vi.stubEnv("HOSTNAME", "127.0.0.1")

const { auth } = await import("@/lib/auth")
const { proxy, config } = await import("./proxy")

let cookie: string

beforeAll(async () => {
	const res = await auth.handler(
		new Request(`${ORIGIN}/api/auth/sign-in/anonymous`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: ORIGIN },
			body: "{}",
		}),
	)
	cookie = res.headers.getSetCookie()[0].split(";")[0]
})

const call = (path: string, init?: { method?: string; headers?: Record<string, string> }) =>
	proxy(new NextRequest(`${ORIGIN}${path}`, init))

describe("proxy CORS", () => {
	it("does not answer API preflights with a wildcard origin", async () => {
		const res = await call("/api/v1/instances/run", {
			method: "OPTIONS",
			headers: {
				origin: "http://evil.example",
				"access-control-request-method": "POST",
				"access-control-request-headers": "authorization",
			},
		})
		expect(res.headers.get("access-control-allow-origin")).toBeNull()
		expect(res.headers.get("access-control-allow-headers")).toBeNull()
	})

	it("does not add CORS headers to API responses", async () => {
		const res = await call("/api/v1/instances/run", {
			method: "POST",
			headers: { origin: "http://evil.example" },
		})
		expect(res.headers.get("access-control-allow-origin")).toBeNull()
	})

	it("does not run on API routes at all", () => {
		expect(config.matcher.some((m) => m.startsWith("/api"))).toBe(false)
	})
})

describe("proxy redirectTo", () => {
	it.each([
		["//evil.example"],
		["/\\evil.example"],
		["\\\\evil.example"],
		["https://evil.example"],
		["/\t/evil.example"],
	])("does not redirect an authenticated user to %s", async (redirectTo) => {
		const res = await call(`/sign-in?redirectTo=${encodeURIComponent(redirectTo)}`, {
			headers: { cookie },
		})
		expect(res.status).toBe(307)
		const location = new URL(res.headers.get("location")!)
		expect(location.origin).toBe(ORIGIN)
		expect(location.pathname).toBe("/")
	})

	it("redirects to a same-origin path", async () => {
		const res = await call(`/sign-in?redirectTo=${encodeURIComponent("/instances/abc?x=1")}`, {
			headers: { cookie },
		})
		expect(res.headers.get("location")).toBe(`${ORIGIN}/instances/abc?x=1`)
	})
})

describe("proxy CLI login", () => {
	it("sends a signed-out /cli visit to sign-in keeping the code", async () => {
		expect(config.matcher).toContain("/cli")
		const res = await call("/cli?code=ABCD2345")
		expect(res.status).toBe(307)
		const location = new URL(res.headers.get("location")!)
		expect(location.pathname).toBe("/sign-in")
		expect(location.searchParams.get("redirectTo")).toBe("/cli?code=ABCD2345")
	})
})
