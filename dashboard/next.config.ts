import type { NextConfig } from "next"

const nextConfig: NextConfig = {
	compress: true,
	// stop next dev from generating AGENTS.md
	agentRules: false,
}

export default nextConfig
