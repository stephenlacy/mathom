import type { JSONRPCMessage, Transport } from "@modelcontextprotocol/client"
import { describe, expect, it } from "vitest"
import { mcpProxy } from "../src/transport"

const fakeTransport = (send: Transport["send"]): Transport => ({
	start: async () => {},
	close: async () => {},
	send,
})

describe("mcpProxy", () => {
	it("forwards requests only after notifications/initialized has been delivered", async () => {
		const events: string[] = []
		const server = fakeTransport(async (message) => {
			const m = message as { method?: string }
			events.push(`start ${m.method}`)
			// simulate HTTP POST latency
			await new Promise((r) => setTimeout(r, 20))
			events.push(`done ${m.method}`)
		})
		const client = fakeTransport(async () => {})
		mcpProxy({ transportToClient: client, transportToServer: server })

		client.onmessage?.({ jsonrpc: "2.0", method: "notifications/initialized" } as JSONRPCMessage)
		client.onmessage?.({ jsonrpc: "2.0", id: 2, method: "tools/list" } as JSONRPCMessage)
		client.onmessage?.({ jsonrpc: "2.0", id: 3, method: "tools/call" } as JSONRPCMessage)
		await new Promise((r) => setTimeout(r, 100))

		expect(events.indexOf("start tools/list")).toBeGreaterThan(
			events.indexOf("done notifications/initialized"),
		)
		// later messages keep their order and are not serialized behind each other
		expect(events.indexOf("start tools/call")).toBe(events.indexOf("start tools/list") + 1)
	})
})
