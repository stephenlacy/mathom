import type { BetterAuthPluginDBSchema } from "@better-auth/core/db"
import { defineErrorCodes } from "@better-auth/core/utils/error-codes"
import type { BetterAuthPlugin, InferOptionSchema, User } from "better-auth"
import { APIError, createAuthEndpoint } from "better-auth/api"
import { setSessionCookie } from "better-auth/cookies"
import { mergeSchema } from "better-auth/db"
import { config } from "../config"

export interface UserWithAnonymous extends User {
	isAnonymous: boolean
}

export interface LocalAnonymousOptions {
	userId?: string
	// Static email to use for local development
	email?: string
	name?: string
	schema?: InferOptionSchema<typeof schema>
}

const schema = {
	user: {
		fields: {
			isAnonymous: {
				type: "boolean",
				required: false,
			},
		},
	},
} satisfies BetterAuthPluginDBSchema

export const localAnonymous = (options?: LocalAnonymousOptions) => {
	const STATIC_EMAIL = options?.email || "local@anonymous.dev"
	const STATIC_NAME = options?.name || "Local Anonymous User"

	const ERROR_CODES = defineErrorCodes({
		FAILED_TO_CREATE_USER: "Failed to create user",
		COULD_NOT_CREATE_SESSION: "Could not create session",
		NOT_LOCAL_MODE: "Local anonymous plugin only works in local mode",
	})

	return {
		id: "local-anonymous",
		endpoints: {
			signInAnonymous: createAuthEndpoint(
				"/sign-in/anonymous",
				{
					method: "POST",
					metadata: {
						openapi: {
							description: "Sign in anonymously (local mode)",
							responses: {
								200: {
									description: "Sign in anonymously",
									content: {
										"application/json": {
											schema: {
												type: "object",
												properties: {
													user: {
														$ref: "#/components/schemas/User",
													},
													session: {
														$ref: "#/components/schemas/Session",
													},
												},
											},
										},
									},
								},
							},
						},
					},
				},
				async (ctx) => {
					if (!config.isLocal) {
						throw APIError.from("BAD_REQUEST", ERROR_CODES.NOT_LOCAL_MODE)
					}

					// Try to find existing user by email
					let user: UserWithAnonymous | null = null
					try {
						const userResult = await ctx.context.internalAdapter.findUserByEmail(STATIC_EMAIL)
						user = userResult?.user as UserWithAnonymous | null
					} catch {
						// ignore error
					}

					if (!user) {
						try {
							const newUser = await ctx.context.internalAdapter.createUser(
								{
									email: STATIC_EMAIL,
									emailVerified: false,
									isAnonymous: true,
									name: STATIC_NAME,
									createdAt: new Date(),
									updatedAt: new Date(),
								},
								{ method: "anonymous" },
							)
							if (!newUser) {
								throw APIError.from("INTERNAL_SERVER_ERROR", ERROR_CODES.FAILED_TO_CREATE_USER)
							}
							user = newUser as UserWithAnonymous
						} catch (error: any) {
							// If we get a duplicate key error due to concurrent requests
							if (error.code === "23505") {
								try {
									const userResult = await ctx.context.internalAdapter.findUserByEmail(STATIC_EMAIL)
									user = userResult?.user as UserWithAnonymous | null
								} catch {
									// ignore error
								}
							}

							if (!user) {
								throw APIError.from("INTERNAL_SERVER_ERROR", ERROR_CODES.FAILED_TO_CREATE_USER)
							}
						}
					}

					// Create session using the correct Better Auth API
					const session = await ctx.context.internalAdapter.createSession(user.id)
					if (!session) {
						throw APIError.from("BAD_REQUEST", ERROR_CODES.COULD_NOT_CREATE_SESSION)
					}

					// Set session cookie
					await setSessionCookie(ctx, {
						session: session,
						user: user,
					})

					return ctx.json({
						token: session.token,
						user: {
							id: user.id,
							email: user.email,
							emailVerified: user.emailVerified,
							name: user.name,
							createdAt: user.createdAt,
							updatedAt: user.updatedAt,
						},
					})
				},
			),
		},
		schema: mergeSchema(schema, options?.schema),
		$ERROR_CODES: ERROR_CODES,
	} satisfies BetterAuthPlugin
}
