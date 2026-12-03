import { describe, expect, it } from "vitest"
import { login } from "../src/commands/auth/login"

const API = "http://mathom.test/api/v1"

type Call = { url: string; method: string; body: unknown }

function fakeServer(pollResponses: [number, unknown][]) {
	const calls: Call[] = []
	const fetch = (async (url: string, init?: RequestInit) => {
		const body = init?.body ? JSON.parse(String(init.body)) : undefined
		calls.push({ url, method: init?.method ?? "GET", body })
		if (url === `${API}/auth/cli-verification`) {
			return Response.json({ code: "SRVCODE1", deviceSecret: "device-secret" }, { status: 201 })
		}
		if (url === `${API}/auth/cli-verification/SRVCODE1/token`) {
			const [status, payload] = pollResponses.shift() ?? [500, {}]
			return Response.json(payload, { status })
		}
		return new Response(null, { status: 404 })
	}) as typeof globalThis.fetch
	return { fetch, calls }
}

const deps = (fetch: typeof globalThis.fetch, opened: string[] = []) => ({
	apiUrl: API,
	fetch,
	openBrowser: (url: string) => opened.push(url),
	display: () => {},
	sleep: async () => {},
})

describe("mcx auth login", () => {
	it("uses the server-issued code and polls with the device secret", async () => {
		const { fetch, calls } = fakeServer([
			[202, { status: "pending" }],
			[429, { error: "Too many requests" }],
			[200, { accessToken: "the-key" }],
		])
		const opened: string[] = []
		const token = await login(deps(fetch, opened))

		expect(token).toBe("the-key")
		expect(calls[0]).toMatchObject({ method: "POST", url: `${API}/auth/cli-verification` })
		expect(calls[0]?.body).not.toHaveProperty("code")
		expect(opened).toEqual(["http://mathom.test/cli?code=SRVCODE1"])
		const polls = calls.slice(1)
		expect(polls).toHaveLength(3)
		for (const p of polls) {
			expect(p).toMatchObject({ method: "POST", body: { deviceSecret: "device-secret" } })
		}
	})

	it("stops when the code expires", async () => {
		const { fetch } = fakeServer([[404, { error: "Code not found or expired" }]])
		await expect(login(deps(fetch))).rejects.toThrow(/expired/)
	})
})
