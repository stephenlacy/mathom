import { createServer, type IncomingMessage } from "node:http"
import type { AddressInfo } from "node:net"
import { StreamableHTTPClientTransport, type Transport } from "@modelcontextprotocol/client"
import { afterEach, describe, expect, it } from "vitest"
import { closeRemote, mcpProxy } from "../src/transport"

const servers: ReturnType<typeof createServer>[] = []

async function fakeMcpServer(delayMs = 0) {
	const requests: IncomingMessage[] = []
	const server = createServer((req, res) => {
		requests.push(req)
		setTimeout(() => res.writeHead(200).end(), delayMs)
	})
	servers.push(server)
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
	const { port } = server.address() as AddressInfo
	return { url: new URL(`http://127.0.0.1:${port}/mcp/x`), requests }
}

afterEach(() => {
	for (const s of servers.splice(0)) s.close()
})

const remoteWithSession = async (url: URL) => {
	const transport = new StreamableHTTPClientTransport(url, {
		sessionId: "sess-1",
		requestInit: { headers: { "X-Api-Key": "k" } },
	})
	await transport.start()
	return transport
}

const deletes = (requests: IncomingMessage[]) =>
	requests.filter((r) => r.method === "DELETE").map((r) => r.headers["mcp-session-id"])

describe("remote session shutdown", () => {
	it("closeRemote sends DELETE with the session id", async () => {
		const { url, requests } = await fakeMcpServer()
		await closeRemote(await remoteWithSession(url))
		expect(deletes(requests)).toEqual(["sess-1"])
	})

	it("terminates the remote session when the local client disconnects", async () => {
		const { url, requests } = await fakeMcpServer()
		const client: Transport = { start: async () => {}, close: async () => {}, send: async () => {} }
		mcpProxy({ transportToClient: client, transportToServer: await remoteWithSession(url) })
		client.onclose?.()
		await new Promise((r) => setTimeout(r, 100))
		expect(deletes(requests)).toEqual(["sess-1"])
	})

	// stdin end runs both the signal-handler cleanup and the proxy onclose
	it("concurrent shutdown paths send one DELETE and do not reject", async () => {
		const { url, requests } = await fakeMcpServer(50)
		const remote = await remoteWithSession(url)
		const results = await Promise.allSettled([closeRemote(remote), closeRemote(remote)])
		expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"])
		expect(deletes(requests)).toEqual(["sess-1"])
	})
})
