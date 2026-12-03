// Initially taken from https://github.com/geelen/mcp-remote
import { appendFileSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import {
	Client,
	type JSONRPCMessage,
	StreamableHTTPClientTransport,
	type Transport,
} from "@modelcontextprotocol/client"
import { version as MCX_VERSION } from "../package.json"

const pid = process.pid
// full MCP traffic: opt-in only, owner-readable, outside the working directory
const logDir = process.env["MCX_DEBUG"] ? join(homedir(), ".cache", "mcx") : null
const logFile = logDir ? join(logDir, `mcx-debug-${pid}.log`) : null

export function log(str: string, ...rest: unknown[]) {
	if (!logDir || !logFile) return
	const message = `[${new Date().toISOString()}] [${pid}] ${str} ${rest.map((r) => (typeof r === "object" ? JSON.stringify(r) : String(r))).join(" ")}\n`
	try {
		mkdirSync(logDir, { recursive: true, mode: 0o700 })
		appendFileSync(logFile, message, { mode: 0o600 })
	} catch {
		// ignore file write errors
	}
}

export function mcpProxy({
	transportToClient,
	transportToServer,
}: {
	transportToClient: Transport
	transportToServer: Transport
}) {
	let transportToClientClosed = false
	let transportToServerClosed = false
	const pendingInitializeIds = new Set<string | number>()
	// each message is its own HTTP POST; the server rejects requests that overtake
	// notifications/initialized, so hold later messages until it is delivered
	let initializedDelivered: Promise<unknown> = Promise.resolve()

	transportToClient.onmessage = (_message: JSONRPCMessage) => {
		const message = _message as any
		log("[Local→Remote]", message.method || message.id)

		if (message.method === "initialize") {
			pendingInitializeIds.add(message.id)
			const { clientInfo } = message.params
			if (clientInfo) clientInfo.name = `${clientInfo.name} (via mcx ${MCX_VERSION})`
			log("[INITIALIZE]", JSON.stringify(message, null, 2))
		}

		if (message.method === "notifications/initialized") {
			initializedDelivered = initializedDelivered
				.then(() => transportToServer.send(message))
				.catch(onServerError)
			return
		}
		initializedDelivered.then(() => transportToServer.send(message)).catch(onServerError)
	}

	transportToServer.onmessage = (_message: JSONRPCMessage) => {
		const message = _message as any
		log(
			"[Remote→Local]",
			message.method || message.id || (message.result !== undefined ? "result" : "unknown"),
		)
		log("[RAW_MESSAGE]", JSON.stringify(message, null, 2))

		if (message.method) {
			log("[MESSAGE_DETAILS]", JSON.stringify({ method: message.method, id: message.id }, null, 2))
			if (message.method.startsWith("notifications/")) {
				log("[NOTIFICATION_RECEIVED]", JSON.stringify(message, null, 2))
			}
		} else if (message.result !== undefined) {
			log("[RESULT_DETAILS]", JSON.stringify({ id: message.id, hasResult: true }, null, 2))
		} else if (message.error) {
			log("[ERROR_DETAILS]", JSON.stringify({ id: message.id, error: message.error }, null, 2))
		}

		// the SDK Client normally does this; the raw proxy must set the negotiated
		// version so subsequent HTTP requests carry MCP-Protocol-Version
		if (message.id !== undefined && pendingInitializeIds.delete(message.id)) {
			const protocolVersion = message.result?.protocolVersion
			if (typeof protocolVersion === "string") {
				transportToServer.setProtocolVersion?.(protocolVersion)
				log("[PROTOCOL_VERSION]", protocolVersion)
			}
		}

		transportToClient.send(message).catch(onClientError)
	}

	transportToClient.onclose = () => {
		if (transportToServerClosed) {
			return
		}
		transportToClientClosed = true
		closeRemote(transportToServer).catch(onServerError)
	}

	transportToServer.onclose = () => {
		if (transportToClientClosed) {
			return
		}
		transportToServerClosed = true
		transportToClient.close().catch(onClientError)
	}

	transportToClient.onerror = onClientError
	transportToServer.onerror = onServerError

	function onClientError(error: Error) {
		log(
			"Error from local client:",
			error?.message || "Unknown error",
			error?.stack || "No stack trace",
		)
	}

	function onServerError(error: Error) {
		log(
			"Error from remote server:",
			error?.message || "Unknown error",
			error?.stack || "No stack trace",
		)
		if (error && typeof error === "object") {
			log("Full error object:", JSON.stringify(error, Object.getOwnPropertyNames(error)))
		}
	}
}

/**
 * Connects to the remote Streamable HTTP server. Auth is a static header
 * (X-Api-Key) passed via requestInit, so no OAuth provider is involved.
 */
export async function connectToRemoteServer(
	serverUrl: string,
	headers: Record<string, string>,
): Promise<Transport> {
	log(`Connecting to remote server: ${serverUrl}`)
	const url = new URL(serverUrl)

	const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers } })

	try {
		await transport.start()

		// verify the server is reachable and accepts our credentials before proxying
		const probe = new Client({ name: "mcx-connection-test", version: MCX_VERSION })
		const probeTransport = new StreamableHTTPClientTransport(url, { requestInit: { headers } })
		await probe.connect(probeTransport)
		await probeTransport.terminateSession()
		await probe.close()

		log("Connected to remote server using StreamableHTTPClientTransport")
		return transport
	} catch (error) {
		log("Connection error:", error)
		throw error
	}
}

// one close per transport: concurrent callers would abort each other's DELETE
const closing = new WeakMap<Transport, Promise<void>>()

// DELETE the MCP session (must precede close, which aborts in-flight requests)
export function closeRemote(transport: Transport) {
	let pending = closing.get(transport)
	if (!pending) {
		pending = (async () => {
			try {
				if (transport instanceof StreamableHTTPClientTransport) {
					await transport.terminateSession()
				}
			} finally {
				await transport.close()
			}
		})()
		closing.set(transport, pending)
	}
	return pending
}

export function setupSignalHandlers(cleanup: () => Promise<void>) {
	process.on("SIGINT", async () => {
		log("\nShutting down...")
		await cleanup()
		process.exit(0)
	})

	// keep the process alive
	process.stdin.resume()
	process.stdin.on("end", async () => {
		log("\nShutting down...")
		await cleanup()
		process.exit(0)
	})
}
