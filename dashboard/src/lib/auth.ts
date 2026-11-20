import { apiKey } from "@better-auth/api-key"
import { betterAuth } from "better-auth"
import { drizzleAdapter } from "better-auth/adapters/drizzle"
import { bearer, magicLink } from "better-auth/plugins"
import { headers } from "next/headers"
import { redirect } from "next/navigation"
import { typeid } from "typeid-js"
import { db } from "@/db/drizzle"
import * as schema from "@/db/schema"
import { config } from "./config"
import { localAnonymous } from "./plugins/local-anonymous"

const plugins = [
	apiKey({
		permissions: {
			defaultPermissions: {
				logs: ["read"],
			},
		},
		rateLimit: {
			enabled: false,
		},
		// mcx authenticates API routes with x-api-key via getSession
		enableSessionForAPIKeys: true,
		// keep the owning user in api_keys.user_id (read by podrift)
		schema: {
			apikey: {
				fields: {
					referenceId: "userId",
				},
			},
		},
	}),
	bearer(),
	magicLink({
		sendMagicLink: async ({ email, token, url }) => {
			console.log({ email, token, url })
		},
	}),
	...(config.isLocal ? [localAnonymous()] : []),
]

export const auth = betterAuth({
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

export async function getUser() {
	const session = await auth.api.getSession({
		headers: await headers(),
	})
	if (!session?.user) {
		redirect("/sign-in")
	}
	return session.user
}
