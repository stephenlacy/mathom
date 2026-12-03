import { chmodSync, existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

const mode = (p: string) => statSync(p).mode & 0o777

function freshHome() {
	const home = mkdtempSync(join(tmpdir(), "mcx-home-"))
	vi.resetModules()
	vi.stubEnv("HOME", home)
	return home
}

afterEach(() => {
	vi.unstubAllEnvs()
})

describe("config file", () => {
	it("writes the token file 0600 in a 0700 directory", async () => {
		const home = freshHome()
		const { config } = await import("../src/config")
		config.set({ accessToken: "secret" })
		expect(mode(join(home, ".config", "mathom"))).toBe(0o700)
		expect(mode(join(home, ".config", "mathom", "config.json"))).toBe(0o600)
	})

	it("tightens an existing world-readable token file", async () => {
		const home = freshHome()
		const dir = join(home, ".config", "mathom")
		mkdirSync(dir, { recursive: true, mode: 0o755 })
		writeFileSync(join(dir, "config.json"), "{}", { mode: 0o644 })
		chmodSync(dir, 0o755)
		const { config } = await import("../src/config")
		config.set({ accessToken: "secret" })
		expect(mode(dir)).toBe(0o700)
		expect(mode(join(dir, "config.json"))).toBe(0o600)
	})
})

describe("debug log", () => {
	const cwdLog = join(process.cwd(), `mcx-debug-${process.pid}.log`)

	it("writes nothing unless MCX_DEBUG is set", async () => {
		const home = freshHome()
		vi.stubEnv("MCX_DEBUG", "")
		const { log } = await import("../src/transport")
		log("[RAW_MESSAGE]", { secret: "x" })
		expect(existsSync(cwdLog)).toBe(false)
		expect(existsSync(join(home, ".cache", "mcx"))).toBe(false)
	})

	it("writes to ~/.cache/mcx with mode 0600 when MCX_DEBUG is set", async () => {
		const home = freshHome()
		vi.stubEnv("MCX_DEBUG", "1")
		const { log } = await import("../src/transport")
		log("hello")
		const file = join(home, ".cache", "mcx", `mcx-debug-${process.pid}.log`)
		expect(mode(file)).toBe(0o600)
		expect(mode(join(home, ".cache", "mcx"))).toBe(0o700)
		expect(existsSync(cwdLog)).toBe(false)
	})
})
