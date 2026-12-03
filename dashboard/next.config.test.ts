import { expect, it } from "vitest"
import nextConfig from "./next.config"

it("disables next dev writing AGENTS.md", () => {
	expect(nextConfig.agentRules).toBe(false)
})
