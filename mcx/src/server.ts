import { StdioServerTransport } from "@modelcontextprotocol/server/stdio"
import type { ApiResponses } from "./api"
import type { Config } from "./config"
import { closeRemote, connectToRemoteServer, log, mcpProxy, setupSignalHandlers } from "./transport"

export async function server(cfg: Config, opts: ApiResponses["instances"]["run"]) {
	const localTransport = new StdioServerTransport()
	const headers: Record<string, string> = {}
	if (cfg.accessToken) {
		headers["X-Api-Key"] = cfg.accessToken
	}

	try {
		const remoteTransport = await connectToRemoteServer(opts.uri, headers)

		mcpProxy({
			transportToClient: localTransport,
			transportToServer: remoteTransport,
		})

		// start the local STDIO server after the remote connection is established
		await localTransport.start()
		log("Local STDIO server running")
		log("Proxy established successfully between local STDIO and remote transport")

		setupSignalHandlers(async () => {
			await closeRemote(remoteTransport)
			await localTransport.close()
		})
	} catch (error) {
		console.error("Error establishing proxy:", error)
		process.exit(1)
	}
}
