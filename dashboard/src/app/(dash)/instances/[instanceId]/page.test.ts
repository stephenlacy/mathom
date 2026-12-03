import type { ReactElement } from "react"
import { describe, expect, it, vi } from "vitest"

const instance = {
	id: "instances_01jz0000000000000000000000",
	userId: "users_01jz0000000000000000000000",
	name: "srv",
	runtime: "node",
	cmd: "npx",
	args: ["-y"],
	env: { GITHUB_TOKEN: "ghp_secret" },
	status: "running",
	exitCode: null,
	slug: "",
	apiKey: "instance-api-key-secret",
	createdAt: new Date(),
	updatedAt: new Date(),
}

vi.mock("@/lib/auth", () => ({ getUser: async () => ({ id: instance.userId }) }))
vi.mock("@/core/instances", () => ({ getInstance: async () => instance }))

const { default: InstancePage } = await import("./page")
const { InstanceView } = await import("./view")

function findProps(node: unknown, type: unknown): Record<string, unknown> | null {
	if (!node || typeof node !== "object") return null
	const el = node as ReactElement<{ children?: unknown }>
	if (el.type === type) return el.props as Record<string, unknown>
	const children = ([] as unknown[]).concat(el.props?.children ?? [])
	for (const child of children) {
		const found = findProps(child, type)
		if (found) return found
	}
	return null
}

describe("instance page", () => {
	it("does not pass the api key or env values to the client component", async () => {
		const page = await InstancePage({ params: Promise.resolve({ instanceId: instance.id }) })
		const props = findProps(page, InstanceView)
		expect(props).not.toBeNull()
		const serialized = JSON.stringify(props)
		expect(serialized).not.toContain(instance.apiKey)
		expect(serialized).not.toContain("ghp_secret")
		expect(props?.instance).toEqual({
			id: instance.id,
			name: "srv",
			runtime: "node",
			cmd: "npx",
			args: ["-y"],
			status: "running",
			exitCode: null,
		})
	})
})
