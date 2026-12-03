import { spawn } from "node:child_process"
import { buildCommand, buildRouteMap } from "@stricli/core"
import color from "picocolors"
import { config } from "../../config"
import { login } from "./login"

const openBrowser = (url: string) => {
	const platform = process.platform
	let command: string

	if (platform === "darwin") {
		command = "open"
	} else if (platform === "win32") {
		command = "start"
	} else {
		command = "xdg-open"
	}

	spawn(command, [url], { detached: true, stdio: "ignore" })
}

const displayCliVibes = (code: string) => {
	const cc = color.cyan(color.bold(code))
	console.log("\n┌─────────────────────────────────────┐")
	console.log("│             MCX LOGIN               │")
	console.log("├─────────────────────────────────────┤")
	console.log("│                                     │")
	console.log(`│   Your verification code is:        │`)
	console.log(`│                                     │`)
	console.log(`│              ${cc}               │`)
	console.log("│                                     │")
	console.log("│   Please confirm in your browser    │")
	console.log("│                                     │")
	console.log("└─────────────────────────────────────┘")
	console.log("\nWaiting for confirmation...\n")
}

export const loginCommand = buildCommand({
	func: async () => {
		try {
			const accessToken = await login({
				apiUrl: config.get().apiUrl!,
				fetch,
				openBrowser,
				display: displayCliVibes,
				sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
			})

			config.set({ accessToken })

			console.log(color.bold(color.green("Authenticated!")))
		} catch (error) {
			console.log(
				`\nAuthentication failed: ${error instanceof Error ? error.message : "Unknown error"}`,
			)
			process.exit(1)
		}
	},
	docs: {
		brief: "Log in",
	},
	parameters: {
		flags: {},
		positional: {
			kind: "tuple",
			parameters: [],
		},
	},
})

export const logoutCommand = buildCommand({
	func: () => {},
	docs: {
		brief: "Log out",
	},
	parameters: {
		flags: {},
		positional: {
			kind: "tuple",
			parameters: [],
		},
	},
})

export const authRoutes = buildRouteMap({
	routes: {
		login: loginCommand,
		logout: logoutCommand,
	},
	docs: {
		brief: "Authentication commands",
	},
})
