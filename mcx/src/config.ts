import fs from "node:fs"
import path from "node:path"

export type Config = {
	accessToken?: string
	apiUrl?: string
}

const DEFAULT_API_URL = "http://localhost:5050/api/v1"

// @ts-expect-error
const homeDir = process.env.HOME || process.env.USERPROFILE
const configDir = path.join(homeDir || "~", ".config")
const configFile = path.join(configDir, "mathom", "config.json")

const get = () => {
	let config: Config = {}
	try {
		const file = fs.readFileSync(configFile, "utf-8")
		config = JSON.parse(file) as Config
	} catch {
		// Ignore file read errors, just use empty config
	}

	const mathomUrl = process.env["MATHOM_URL"]
	if (mathomUrl) {
		const url = new URL(mathomUrl)
		url.pathname = path.join(url.pathname, "/api/v1")
		config.apiUrl = url.toString()
	}

	if (!config.apiUrl) {
		config.apiUrl = DEFAULT_API_URL
	}

	return config
}
const set = (params: Partial<Config>) => {
	const config: Config = {
		...get(),
		...params,
	}
	try {
		// holds the API key: owner-only, and tighten files created by older versions
		const dir = path.dirname(configFile)
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
		fs.chmodSync(dir, 0o700)
		fs.writeFileSync(configFile, JSON.stringify(config, null, 2), { mode: 0o600 })
		fs.chmodSync(configFile, 0o600)
		return config
	} catch (e) {
		console.error("Error writing config file", e)
	}
}

export const config = {
	get,
	set,
}
