import { apiKey } from "@better-auth/api-key"
import { betterAuth } from "better-auth"
import { drizzleAdapter } from "better-auth/adapters/drizzle"
import { APIError } from "better-auth/api"
import { magicLink } from "better-auth/plugins"
import { headers } from "next/headers"
import { redirect } from "next/navigation"
import { typeid } from "typeid-js"
import { db } from "@/db/drizzle"
import * as schema from "@/db/schema"
import { config } from "./config"
import { localAnonymous } from "./plugins/local-anonymous"

const secret = process.env.BETTER_AUTH_SECRET
if (!secret || secret === "changeme" || secret.length < 32) {
	throw new Error(
		"BETTER_AUTH_SECRET must be a random value of at least 32 characters (generate with: openssl rand -base64 32)",
	)
}

// "default": user/CLI keys, usable as a session via x-api-key (mcx).
// "instance": per-instance keys for podrift /run, never a session.
export const API_KEY_CONFIG = { user: "default", instance: "instance" } as const

const plugins = [
	apiKey(
		[
			{
				configId: API_KEY_CONFIG.user,
				permissions: { defaultPermissions: { logs: ["read"] } },
				rateLimit: { enabled: false },
				enableSessionForAPIKeys: true,
			},
			{
				configId: API_KEY_CONFIG.instance,
				rateLimit: { enabled: false },
				enableSessionForAPIKeys: false,
			},
		],
		{
			// keep the owning user in api_keys.user_id (read by podrift)
			schema: { apikey: { fields: { referenceId: "userId" } } },
		},
	),
	magicLink({
		sendMagicLink: async ({ url }) => {
			if (!config.isLocal) {
				throw new Error("Email sender not configured")
			}
			console.log(`magic link: ${url}`)
		},
	}),
	...(config.isLocal ? [localAnonymous()] : []),
]

export const auth = betterAuth({
	secret,
	socialProviders: {
		github: {
			clientId: process.env.GITHUB_CLIENT_ID!,
			clientSecret: process.env.GITHUB_CLIENT_SECRET!,
		},
	},
	advanced: {
		database: {
			generateId: ({ model }) => {
				return typeid(model).toString()
			},
		},
		cookiePrefix: "mathom",
	},
	session: {
		cookieCache: {
			enabled: true,
			maxAge: 30 * 60, // in seconds
		},
	},
	rateLimit: {
		enabled: false,
	},
	trustedOrigins: ["http://localhost:5050", "http://dashboard:5050"],
	plugins,
	database: drizzleAdapter(db, {
		provider: "pg",
		schema: { ...schema, apikeys: schema.apiKeys },
		usePlural: true,
	}),
})

// an unknown x-api-key makes getSession throw; treat it as signed out
export async function getRequestSession(requestHeaders: Headers) {
	try {
		return await auth.api.getSession({ headers: requestHeaders })
	} catch (e) {
		if (e instanceof APIError && e.body?.code === "INVALID_API_KEY") return null
		throw e
	}
}

export async function getUser() {
	const session = await auth.api.getSession({
		headers: await headers(),
	})
	if (!session?.user) {
		redirect("/sign-in")
	}
	return session.user
}
