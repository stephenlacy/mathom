/*
 *
 * adapted from https://github.com/cloudflare/workers-oauth-provider
 * */

import { createHash, createHmac, timingSafeEqual } from "node:crypto"
import { and, eq, gt } from "drizzle-orm"
import { type NextRequest, NextResponse } from "next/server"
import { typeid } from "typeid-js"
import { db } from "@/db/drizzle"
import { oauthClients, oauthGrants, oauthTokens } from "@/db/schema/oauth"

// Constants
const TOKEN_LENGTH = 32
const DEFAULT_ACCESS_TOKEN_TTL = 60 * 60 // 1 hour in seconds
const GRANT_TYPES = ["authorization_code", "refresh_token"]
const DEFAULT_AUTH_METHOD = "client_secret_basic"
const AUTH_CODE_TTL_MS = 10 * 60 * 1000
const REGISTRATION_LIMIT = 10
const REGISTRATION_WINDOW_MS = 10 * 60 * 1000

// Types
export interface AuthRequest {
	responseType: string
	clientId: string
	redirectUri: string
	scope: string[]
	state: string
	codeChallenge?: string
	codeChallengeMethod?: string
}

export interface CompleteAuthorizationOptions {
	request: AuthRequest
	userId: string
	metadata: any
	scope: string[]
	props: any
}

const corsHeaders = () => ({
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
	"Access-Control-Allow-Headers": "Content-Type, Authorization, mcp-protocol-version",
	"Content-Type": "application/json",
})

/**
 * Parses OAuth authorization parameters (query string or consent form body)
 */
export function parseAuthParams(params: URLSearchParams): AuthRequest {
	return {
		responseType: params.get("response_type") || "",
		clientId: params.get("client_id") || "",
		redirectUri: params.get("redirect_uri") || "",
		scope: (params.get("scope") || "").split(" ").filter(Boolean),
		state: params.get("state") || "",
		codeChallenge: params.get("code_challenge") || undefined,
		codeChallengeMethod: params.get("code_challenge_method") || undefined,
	}
}

/**
 * Serializes an AuthRequest back to OAuth parameters
 */
export function authRequestToParams(req: AuthRequest): Record<string, string> {
	const out: Record<string, string> = {
		response_type: req.responseType,
		client_id: req.clientId,
		redirect_uri: req.redirectUri,
	}
	if (req.scope.length) out.scope = req.scope.join(" ")
	if (req.state) out.state = req.state
	if (req.codeChallenge) out.code_challenge = req.codeChallenge
	if (req.codeChallengeMethod) out.code_challenge_method = req.codeChallengeMethod
	return out
}

function hmacKey(): string {
	const secret = process.env.BETTER_AUTH_SECRET
	if (!secret) throw new Error("BETTER_AUTH_SECRET is not set")
	return secret
}

/**
 * CSRF token for the consent form, bound to the session and the exact request params
 */
export function createConsentToken(sessionId: string, req: AuthRequest): string {
	const payload = JSON.stringify([
		"oauth-consent",
		sessionId,
		req.responseType,
		req.clientId,
		req.redirectUri,
		req.scope.join(" "),
		req.state,
		req.codeChallenge ?? "",
		req.codeChallengeMethod ?? "",
	])
	return createHmac("sha256", hmacKey()).update(payload).digest("base64url")
}

export function verifyConsentToken(sessionId: string, req: AuthRequest, token: string): boolean {
	const expected = Buffer.from(createConsentToken(sessionId, req))
	const given = Buffer.from(token)
	return given.length === expected.length && timingSafeEqual(given, expected)
}

export function hashClientSecret(secret: string): string {
	return createHash("sha256").update(secret, "utf8").digest("hex")
}

function verifyClientSecret(provided: string, storedHash: string): boolean {
	const a = Buffer.from(hashClientSecret(provided), "hex")
	const b = Buffer.from(storedHash, "hex")
	return a.length === b.length && timingSafeEqual(a, b)
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"])
const FORBIDDEN_SCHEMES = new Set(["javascript:", "data:", "vbscript:", "file:", "blob:", "about:"])

/**
 * Redirect URI policy: https, http only on loopback (RFC 8252 7.3), or a native-app
 * private-use scheme (RFC 8252 7.1, e.g. cursor://). No fragments.
 */
export function isAllowedRedirectUri(uri: string): boolean {
	if (uri.includes("#")) return false
	let url: URL
	try {
		url = new URL(uri)
	} catch {
		return false
	}
	if (url.protocol === "https:") return !!url.hostname
	if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname)
	return !FORBIDDEN_SCHEMES.has(url.protocol)
}

const registrationHits = new Map<string, number[]>()

function registrationRateLimited(key: string): boolean {
	const now = Date.now()
	for (const [k, hits] of registrationHits) {
		if (hits[hits.length - 1] <= now - REGISTRATION_WINDOW_MS) registrationHits.delete(k)
	}
	const hits = (registrationHits.get(key) ?? []).filter((t) => t > now - REGISTRATION_WINDOW_MS)
	if (hits.length >= REGISTRATION_LIMIT) {
		registrationHits.set(key, hits)
		return true
	}
	hits.push(now)
	registrationHits.set(key, hits)
	return false
}

function clientIp(request: NextRequest): string {
	const forwarded = request.headers.get("x-forwarded-for")
	if (forwarded) return forwarded.split(",")[0].trim()
	return request.headers.get("x-real-ip") ?? "unknown"
}

/**
 * Looks up a client by its client ID
 */
export async function lookupClient(clientId: string) {
	const clients = await db
		.select()
		.from(oauthClients)
		.where(eq(oauthClients.clientId, clientId))
		.limit(1)

	return clients[0]
}

/**
 * Helper function to generate a random string
 */
export function generateRandomString(length: number): string {
	const characters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
	let result = ""
	const values = new Uint8Array(length)
	crypto.getRandomValues(values)
	for (let i = 0; i < length; i++) {
		result += characters.charAt(values[i] % characters.length)
	}
	return result
}

/**
 * Generates a token ID by hashing the token value using SHA-256
 */
export async function generateTokenId(token: string): Promise<string> {
	const encoder = new TextEncoder()
	const data = encoder.encode(token)
	const hashBuffer = await crypto.subtle.digest("SHA-256", data)
	const hashArray = Array.from(new Uint8Array(hashBuffer))
	const hashHex = hashArray.map((b) => b.toString(16).padStart(2, "0")).join("")
	return hashHex
}

/**
 * Encodes an ArrayBuffer as base64 string
 */
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
	return btoa(String.fromCharCode(...new Uint8Array(buffer)))
}

/**
 * Decodes a base64 string to an ArrayBuffer
 */
export function base64ToArrayBuffer(base64: string): ArrayBuffer {
	const binaryString = atob(base64)
	const bytes = new Uint8Array(binaryString.length)
	for (let i = 0; i < binaryString.length; i++) {
		bytes[i] = binaryString.charCodeAt(i)
	}
	return bytes.buffer
}

/**
 * Encrypts props data with a newly generated key
 */
export async function encryptProps(data: any): Promise<{ encryptedData: string; key: CryptoKey }> {
	// Generate a new encryption key
	const key = await crypto.subtle.generateKey(
		{
			name: "AES-GCM",
			length: 256,
		},
		true, // extractable
		["encrypt", "decrypt"],
	)

	// Use a constant IV (all zeros) since each key is used only once
	const iv = new Uint8Array(12)

	// Convert data to string
	const jsonData = JSON.stringify(data)
	const encoder = new TextEncoder()
	const encodedData = encoder.encode(jsonData)

	// Encrypt the data
	const encryptedBuffer = await crypto.subtle.encrypt(
		{
			name: "AES-GCM",
			iv,
		},
		key,
		encodedData,
	)

	// Convert to base64 for storage
	return {
		encryptedData: arrayBufferToBase64(encryptedBuffer),
		key,
	}
}

/**
 * Decrypts encrypted props data using the provided key
 */
export async function decryptProps(key: CryptoKey, encryptedData: string): Promise<any> {
	// Convert base64 string back to ArrayBuffer
	const encryptedBuffer = base64ToArrayBuffer(encryptedData)

	// Use the same constant IV (all zeros) that was used for encryption
	const iv = new Uint8Array(12)

	// Decrypt the data
	const decryptedBuffer = await crypto.subtle.decrypt(
		{
			name: "AES-GCM",
			iv,
		},
		key,
		encryptedBuffer,
	)

	// Convert the decrypted buffer to a string, then parse as JSON
	const decoder = new TextDecoder()
	const jsonData = decoder.decode(decryptedBuffer)
	return JSON.parse(jsonData)
}

/**
 * Derives a wrapping key from a token string
 */
export async function deriveKeyFromToken(tokenStr: string): Promise<CryptoKey> {
	const encoder = new TextEncoder()

	// Use a constant key for HMAC
	const WRAPPING_KEY_HMAC_KEY = new Uint8Array([
		0x22, 0x7e, 0x26, 0x86, 0x8d, 0xf1, 0xe1, 0x6d, 0x80, 0x70, 0xea, 0x17, 0x97, 0x5b, 0x47, 0xa6,
		0x82, 0x18, 0xfa, 0x87, 0x28, 0xae, 0xde, 0x85, 0xb5, 0x1d, 0x4a, 0xd9, 0x96, 0xca, 0xca, 0x43,
	])

	// Import the pre-defined HMAC key
	const hmacKey = await crypto.subtle.importKey(
		"raw",
		WRAPPING_KEY_HMAC_KEY,
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	)

	// Use HMAC-SHA256 to derive the wrapping key material
	const hmacResult = await crypto.subtle.sign("HMAC", hmacKey, encoder.encode(tokenStr))

	// Import the HMAC result as the wrapping key
	return await crypto.subtle.importKey(
		"raw",
		hmacResult,
		{ name: "AES-KW" },
		false, // not extractable
		["wrapKey", "unwrapKey"],
	)
}

/**
 * Wraps an encryption key using a token-derived key
 */
export async function wrapKeyWithToken(tokenStr: string, keyToWrap: CryptoKey): Promise<string> {
	// Derive a key from the token
	const wrappingKey = await deriveKeyFromToken(tokenStr)

	// Wrap the encryption key
	const wrappedKeyBuffer = await crypto.subtle.wrapKey("raw", keyToWrap, wrappingKey, {
		name: "AES-KW",
	})

	// Convert to base64 for storage
	return arrayBufferToBase64(wrappedKeyBuffer)
}

/**
 * Unwraps an encryption key using a token-derived key
 */
export async function unwrapKeyWithToken(
	tokenStr: string,
	wrappedKeyBase64: string,
): Promise<CryptoKey> {
	// Derive a key from the token
	const wrappingKey = await deriveKeyFromToken(tokenStr)

	// Convert base64 wrapped key to ArrayBuffer
	const wrappedKeyBuffer = base64ToArrayBuffer(wrappedKeyBase64)

	// Unwrap the key
	return await crypto.subtle.unwrapKey(
		"raw",
		wrappedKeyBuffer,
		wrappingKey,
		{ name: "AES-KW" },
		{ name: "AES-GCM" },
		true, // extractable
		["encrypt", "decrypt"],
	)
}

/**
 * Completes an authorization request by creating a grant and authorization code
 */
export async function completeAuthorization(
	options: CompleteAuthorizationOptions,
): Promise<{ redirectTo: string }> {
	// Generate a unique grant ID using TypeID
	const grantId = typeid("oauth_grants").toString()

	// Encrypt the props data with a new key generated for this grant
	const { encryptedData, key: encryptionKey } = await encryptProps(options.props)

	// Generate an authorization code with embedded user and grant IDs
	const authCodeSecret = generateRandomString(32)
	const authCode = `${options.userId}:${grantId}:${authCodeSecret}`

	// Hash the authorization code
	const authCodeId = await generateTokenId(authCode)

	// Wrap the encryption key with the auth code
	const authCodeWrappedKey = await wrapKeyWithToken(authCode, encryptionKey)

	// Current timestamp
	const now = new Date()

	const expiresAt = new Date(now.getTime() + AUTH_CODE_TTL_MS)

	// Store the grant with the auth code hash
	await db.insert(oauthGrants).values({
		id: grantId,
		clientId: options.request.clientId,
		userId: options.userId,
		scope: options.scope,
		metadata: options.metadata,
		encryptedProps: encryptedData,
		authCodeId,
		authCodeWrappedKey,
		codeChallenge: options.request.codeChallenge,
		codeChallengeMethod: options.request.codeChallengeMethod,
		redirectUri: options.request.redirectUri,
		expiresAt,
	})

	// Build the redirect URL for authorization code flow
	const redirectUrl = new URL(options.request.redirectUri)
	redirectUrl.searchParams.set("code", authCode)
	if (options.request.state) {
		redirectUrl.searchParams.set("state", options.request.state)
	}

	return { redirectTo: redirectUrl.toString() }
}

export type AuthorizationValidation =
	| { isValid: true }
	// redirectable: redirect_uri is verified for client_id, so errors may be sent there
	| { isValid: false; redirectable: boolean; error: string; description: string }

/**
 * Validates authorization request parameters
 */
export async function validateAuthorizationRequest(
	request: AuthRequest,
): Promise<AuthorizationValidation> {
	const fail = (redirectable: boolean, error: string, description: string) =>
		({ isValid: false, redirectable, error, description }) as const

	if (!request.clientId) return fail(false, "invalid_request", "Missing client_id parameter")
	if (!request.redirectUri) return fail(false, "invalid_request", "Missing redirect_uri parameter")

	const client = await lookupClient(request.clientId)
	if (!client) return fail(false, "invalid_client", "Client not found")

	if (!client.redirectUris.includes(request.redirectUri)) {
		return fail(false, "invalid_request", "Redirect URI does not match registered URI")
	}

	if (!request.responseType) return fail(true, "invalid_request", "Missing response_type parameter")
	if (request.responseType !== "code") {
		return fail(true, "unsupported_response_type", "Only code response type is supported")
	}

	if (!request.codeChallenge) return fail(true, "invalid_request", "code_challenge is required")
	if (request.codeChallengeMethod !== "S256") {
		return fail(true, "invalid_request", "code_challenge_method must be S256")
	}

	return { isValid: true }
}

/**
 * Creates an error redirect with OAuth parameters
 */
export function createErrorRedirect(
	redirectUri: string,
	error: string,
	description?: string,
	state?: string,
): string {
	const url = new URL(redirectUri)
	url.searchParams.set("error", error)

	if (description) {
		url.searchParams.set("error_description", description)
	}

	if (state) {
		url.searchParams.set("state", state)
	}

	return url.toString()
}

/**
 * Verifies confidential client credentials; returns an OAuth error or null
 */
function authenticateClient(
	client: { tokenEndpointAuthMethod: string; clientSecret: string | null },
	clientSecret: string | null,
): { error: string; error_description: string } | null {
	if (client.tokenEndpointAuthMethod === "none") return null
	if (!client.clientSecret || !clientSecret) {
		return {
			error: "invalid_client",
			error_description: "Client authentication failed: missing client_secret",
		}
	}
	if (!verifyClientSecret(clientSecret, client.clientSecret)) {
		return {
			error: "invalid_client",
			error_description: "Client authentication failed: invalid client_secret",
		}
	}
	return null
}

/**
 * Handles the auth code exchange for an access token
 */
export async function handleAuthorizationCodeGrant(
	code: string,
	redirectUri: string,
	clientId: string,
	clientSecret: string | null,
	codeVerifier?: string,
): Promise<{
	success: boolean
	data?: {
		access_token: string
		token_type: string
		expires_in: number
		refresh_token: string
		scope: string
	}
	error?: {
		error: string
		error_description: string
	}
}> {
	// Parse the authorization code to extract user ID and grant ID
	const codeParts = code.split(":")
	if (codeParts.length !== 3) {
		return {
			success: false,
			error: {
				error: "invalid_grant",
				error_description: "Invalid authorization code format",
			},
		}
	}

	const [userId, grantId] = codeParts
	const invalidGrant = (description: string) => ({
		success: false as const,
		error: { error: "invalid_grant", error_description: description },
	})

	const [grant] = await db
		.select()
		.from(oauthGrants)
		.where(and(eq(oauthGrants.id, grantId), eq(oauthGrants.userId, userId)))
		.limit(1)
	if (!grant) return invalidGrant("Grant not found or authorization code expired")

	const codeHash = await generateTokenId(code)
	if (!grant.authCodeId || codeHash !== grant.authCodeId) {
		return invalidGrant("Invalid or already used authorization code")
	}
	if (!grant.expiresAt || grant.expiresAt.getTime() <= Date.now()) {
		return invalidGrant("Authorization code expired")
	}
	if (grant.clientId !== clientId) return invalidGrant("Client ID mismatch")

	const client = await lookupClient(clientId)
	if (!client) {
		return {
			success: false,
			error: { error: "invalid_client", error_description: "Client not found" },
		}
	}

	const authError = authenticateClient(client, clientSecret)
	if (authError) return { success: false, error: authError }

	if (!grant.redirectUri || redirectUri !== grant.redirectUri) {
		return invalidGrant("redirect_uri does not match the authorization request")
	}

	if (!grant.codeChallenge || grant.codeChallengeMethod !== "S256") {
		return invalidGrant("Authorization code was issued without PKCE")
	}
	if (!codeVerifier) {
		return {
			success: false,
			error: { error: "invalid_request", error_description: "code_verifier is required" },
		}
	}
	const calculatedChallenge = createHash("sha256").update(codeVerifier).digest("base64url")
	if (calculatedChallenge !== grant.codeChallenge) {
		return invalidGrant("Invalid PKCE code_verifier")
	}

	// Code is valid - generate tokens
	const accessTokenSecret = generateRandomString(TOKEN_LENGTH)
	const refreshTokenSecret = generateRandomString(TOKEN_LENGTH)

	const accessToken = `${userId}:${grantId}:${accessTokenSecret}`
	const refreshToken = `${userId}:${grantId}:${refreshTokenSecret}`

	// Generate token IDs from the full token strings
	const accessTokenId = await generateTokenId(accessToken)
	const refreshTokenId = await generateTokenId(refreshToken)

	// Define access token TTL (1 hour by default)
	const accessTokenTTL = DEFAULT_ACCESS_TOKEN_TTL

	// Current timestamp
	const now = new Date()
	const accessTokenExpiresAt = new Date(now.getTime() + accessTokenTTL * 1000)

	// Get the encryption key for props by unwrapping it using the auth code
	if (!grant.authCodeWrappedKey) {
		return {
			success: false,
			error: {
				error: "server_error",
				error_description: "Missing wrapped key for authorization code",
			},
		}
	}

	const encryptionKey = await unwrapKeyWithToken(code, grant.authCodeWrappedKey)

	// Wrap the keys for the new tokens
	const accessTokenWrappedKey = await wrapKeyWithToken(accessToken, encryptionKey)
	const refreshTokenWrappedKey = await wrapKeyWithToken(refreshToken, encryptionKey)

	// Atomic single-use redemption: only one request can clear a live auth code
	const redeemed = await db
		.update(oauthGrants)
		.set({
			authCodeId: null,
			authCodeWrappedKey: null,
			codeChallenge: null,
			codeChallengeMethod: null,
			refreshTokenId,
			refreshTokenWrappedKey,
			expiresAt: null, // Grant doesn't expire after code exchange
		})
		.where(
			and(
				eq(oauthGrants.id, grantId),
				eq(oauthGrants.userId, userId),
				eq(oauthGrants.authCodeId, codeHash),
				gt(oauthGrants.expiresAt, new Date()),
			),
		)
		.returning()
	if (redeemed.length !== 1) return invalidGrant("Invalid or already used authorization code")

	// Store the access token
	const tokenId = typeid("oauth_tokens").toString()
	await db.insert(oauthTokens).values({
		id: tokenId,
		grantId,
		userId,
		tokenId: accessTokenId,
		expiresAt: accessTokenExpiresAt,
		wrappedEncryptionKey: accessTokenWrappedKey,
		clientId: grant.clientId,
		scope: grant.scope,
		encryptedProps: grant.encryptedProps,
	})

	// Return the tokens
	return {
		success: true,
		data: {
			access_token: accessToken,
			token_type: "bearer",
			expires_in: accessTokenTTL,
			refresh_token: refreshToken,
			scope: grant.scope.join(" "),
		},
	}
}

/**
 * Handles refresh token grant to issue a new access token
 */
export async function handleRefreshTokenGrant(
	refreshToken: string,
	clientId: string,
	clientSecret: string | null,
): Promise<{
	success: boolean
	data?: {
		access_token: string
		token_type: string
		expires_in: number
		refresh_token: string
		scope: string
	}
	error?: {
		error: string
		error_description: string
	}
}> {
	// Parse the token to extract user ID and grant ID
	const tokenParts = refreshToken.split(":")
	if (tokenParts.length !== 3) {
		return {
			success: false,
			error: {
				error: "invalid_grant",
				error_description: "Invalid token format",
			},
		}
	}

	const [userId, grantId, _] = tokenParts

	// Calculate the token hash
	const providedTokenHash = await generateTokenId(refreshToken)

	// Get the associated grant
	const grants = await db
		.select()
		.from(oauthGrants)
		.where(and(eq(oauthGrants.id, grantId), eq(oauthGrants.userId, userId)))
		.limit(1)

	const grant = grants[0]

	if (!grant) {
		return {
			success: false,
			error: {
				error: "invalid_grant",
				error_description: "Grant not found",
			},
		}
	}

	// Check if the provided token matches either the current or previous refresh token
	const isCurrentToken = grant.refreshTokenId === providedTokenHash
	const isPreviousToken = grant.previousRefreshTokenId === providedTokenHash

	if (!isCurrentToken && !isPreviousToken) {
		return {
			success: false,
			error: {
				error: "invalid_grant",
				error_description: "Invalid refresh token",
			},
		}
	}

	// Verify client ID matches
	if (grant.clientId !== clientId) {
		return {
			success: false,
			error: {
				error: "invalid_grant",
				error_description: "Client ID mismatch",
			},
		}
	}

	// Get client to verify credentials
	const client = await lookupClient(clientId)
	if (!client) {
		return {
			success: false,
			error: {
				error: "invalid_client",
				error_description: "Client not found",
			},
		}
	}

	const authError = authenticateClient(client, clientSecret)
	if (authError) return { success: false, error: authError }

	// Generate new tokens
	const accessTokenSecret = generateRandomString(TOKEN_LENGTH)
	const newRefreshTokenSecret = generateRandomString(TOKEN_LENGTH)

	const newAccessToken = `${userId}:${grantId}:${accessTokenSecret}`
	const newRefreshToken = `${userId}:${grantId}:${newRefreshTokenSecret}`

	// Generate token IDs
	const accessTokenId = await generateTokenId(newAccessToken)
	const newRefreshTokenId = await generateTokenId(newRefreshToken)

	// Access token TTL
	const accessTokenTTL = DEFAULT_ACCESS_TOKEN_TTL

	// Current timestamp
	const now = new Date()
	const accessTokenExpiresAt = new Date(now.getTime() + accessTokenTTL * 1000)

	// Determine which wrapped key to use for unwrapping
	let wrappedKeyToUse: string
	if (isCurrentToken && grant.refreshTokenWrappedKey) {
		wrappedKeyToUse = grant.refreshTokenWrappedKey
	} else if (isPreviousToken && grant.previousRefreshTokenWrappedKey) {
		wrappedKeyToUse = grant.previousRefreshTokenWrappedKey
	} else {
		return {
			success: false,
			error: {
				error: "server_error",
				error_description: "Missing wrapped key for refresh token",
			},
		}
	}

	// Unwrap the encryption key using the refresh token
	const encryptionKey = await unwrapKeyWithToken(refreshToken, wrappedKeyToUse)

	// Wrap keys for the new tokens
	const accessTokenWrappedKey = await wrapKeyWithToken(newAccessToken, encryptionKey)
	const newRefreshTokenWrappedKey = await wrapKeyWithToken(newRefreshToken, encryptionKey)

	// Update the grant with token rotation
	// Current token becomes previous, new token becomes current
	await db
		.update(oauthGrants)
		.set({
			previousRefreshTokenId: providedTokenHash,
			previousRefreshTokenWrappedKey: wrappedKeyToUse,
			refreshTokenId: newRefreshTokenId,
			refreshTokenWrappedKey: newRefreshTokenWrappedKey,
		})
		.where(and(eq(oauthGrants.id, grantId), eq(oauthGrants.userId, userId)))

	// Store the new access token
	const tokenId = typeid("oauth_tokens").toString()
	await db.insert(oauthTokens).values({
		id: tokenId,
		grantId,
		userId,
		tokenId: accessTokenId,
		expiresAt: accessTokenExpiresAt,
		wrappedEncryptionKey: accessTokenWrappedKey,
		clientId: grant.clientId,
		scope: grant.scope,
		encryptedProps: grant.encryptedProps,
	})

	// Return the new tokens
	return {
		success: true,
		data: {
			access_token: newAccessToken,
			token_type: "bearer",
			expires_in: accessTokenTTL,
			refresh_token: newRefreshToken,
			scope: grant.scope.join(" "),
		},
	}
}

/**
 * Handle an OAuth token request from clients
 */
export async function handleTokenRequest(request: NextRequest): Promise<NextResponse> {
	// Only accept POST requests
	if (request.method !== "POST") {
		return NextResponse.json(
			{ error: "invalid_request", error_description: "Method not allowed" },
			{ status: 405 },
		)
	}

	// Check content type
	const contentType = request.headers.get("content-type") || ""
	if (!contentType.includes("application/x-www-form-urlencoded")) {
		return NextResponse.json(
			{
				error: "invalid_request",
				error_description: "Content-Type must be application/x-www-form-urlencoded",
			},
			{ status: 400 },
		)
	}

	// Parse form data
	const formData = await request.formData()
	const body: Record<string, string> = {}
	for (const [key, value] of formData.entries()) {
		body[key] = value.toString()
	}

	// Get client authentication
	const authHeader = request.headers.get("authorization")
	let clientId = ""
	let clientSecret: string | null = null

	if (authHeader?.startsWith("Basic ")) {
		// Basic auth
		const credentials = atob(authHeader.substring(6))
		const [id, secret] = credentials.split(":")
		clientId = id
		clientSecret = secret || null
	} else {
		// Form parameters
		clientId = body.client_id
		clientSecret = body.client_secret || null
	}

	if (!clientId) {
		console.error("Client ID is required")
		return NextResponse.json(
			{ error: "invalid_client", error_description: "Client ID is required" },
			{ status: 401 },
		)
	}

	// Handle different grant types
	const grantType = body.grant_type

	if (grantType === "authorization_code") {
		const result = await handleAuthorizationCodeGrant(
			body.code,
			body.redirect_uri,
			clientId,
			clientSecret,
			body.code_verifier,
		)

		if (result.success && result.data) {
			return NextResponse.json(result.data, { headers: corsHeaders() })
		}
		return NextResponse.json(result.error, { status: 400 })
	}

	if (grantType === "refresh_token") {
		const result = await handleRefreshTokenGrant(body.refresh_token, clientId, clientSecret)
		// console.log("result", result)

		if (result.success && result.data) {
			return NextResponse.json(result.data, { headers: corsHeaders() })
		}
		return NextResponse.json(result.error, { status: 400 })
	}
	return NextResponse.json(
		{ error: "unsupported_grant_type", error_description: "Grant type not supported" },
		{ status: 400 },
	)
}

/**
 * Handles client registration requests
 */
export async function handleClientRegistration(request: NextRequest): Promise<NextResponse> {
	// Only accept POST requests
	if (request.method !== "POST") {
		return NextResponse.json(
			{ error: "invalid_request", error_description: "Method not allowed" },
			{ status: 405 },
		)
	}

	if (registrationRateLimited(clientIp(request))) {
		return NextResponse.json(
			{ error: "rate_limited", error_description: "Too many client registrations" },
			{
				status: 429,
				headers: { ...corsHeaders(), "Retry-After": String(REGISTRATION_WINDOW_MS / 1000) },
			},
		)
	}

	// Check content length to ensure it's not too large (1 MiB limit)
	const contentLength = Number.parseInt(request.headers.get("Content-Length") || "0", 10)
	if (contentLength > 1048576) {
		// 1 MiB = 1048576 bytes
		return NextResponse.json(
			{
				error: "invalid_request",
				error_description: "Request payload too large, must be under 1 MiB",
			},
			{ status: 413 },
		)
	}

	try {
		// Parse client metadata
		const clientMetadata = await request.json()

		// Get token endpoint auth method, default to client_secret_basic
		const authMethod =
			validateStringField(clientMetadata.token_endpoint_auth_method) || DEFAULT_AUTH_METHOD
		const isPublicClient = authMethod === "none"

		// Create client ID
		const clientId = generateRandomString(16)

		// Only create client secret for confidential clients
		let clientSecret: string | undefined

		if (!isPublicClient) {
			clientSecret = generateRandomString(32)
		}

		try {
			// Validate redirect URIs - must exist and have at least one entry
			const redirectUris = validateStringArray(clientMetadata.redirect_uris)
			if (!redirectUris || redirectUris.length === 0) {
				throw new Error("At least one redirect URI is required")
			}
			for (const uri of redirectUris) {
				if (!isAllowedRedirectUri(uri)) throw new Error(`Invalid redirect URI: ${uri}`)
			}

			// Create the client record
			const clientInfo = {
				clientId,
				redirectUris,
				clientName: validateStringField(clientMetadata.client_name),
				logoUri: validateStringField(clientMetadata.logo_uri),
				clientUri: validateStringField(clientMetadata.client_uri),
				policyUri: validateStringField(clientMetadata.policy_uri),
				tosUri: validateStringField(clientMetadata.tos_uri),
				jwksUri: validateStringField(clientMetadata.jwks_uri),
				contacts: validateStringArray(clientMetadata.contacts) || [],
				grantTypes: validateStringArray(clientMetadata.grant_types) || GRANT_TYPES,
				responseTypes: validateStringArray(clientMetadata.response_types) || ["code"],
				tokenEndpointAuthMethod: authMethod,
			}

			// Store the client in the database with the authenticated user
			await db.insert(oauthClients).values({
				// userId: session.user.id,
				// @ts-expect-error
				userId: null, // user id is stored from the web UI request
				clientId,
				clientSecret: clientSecret ? hashClientSecret(clientSecret) : null,
				redirectUris,
				clientName: clientInfo.clientName,
				logoUri: clientInfo.logoUri,
				clientUri: clientInfo.clientUri,
				policyUri: clientInfo.policyUri,
				tosUri: clientInfo.tosUri,
				jwksUri: clientInfo.jwksUri,
				contacts: clientInfo.contacts,
				grantTypes: clientInfo.grantTypes,
				responseTypes: clientInfo.responseTypes,
				tokenEndpointAuthMethod: authMethod,
				registrationDate: new Date(),
			})

			// Build the response
			const response: Record<string, any> = {
				client_id: clientInfo.clientId,
				redirect_uris: clientInfo.redirectUris,
				client_name: clientInfo.clientName,
				logo_uri: clientInfo.logoUri,
				client_uri: clientInfo.clientUri,
				policy_uri: clientInfo.policyUri,
				tos_uri: clientInfo.tosUri,
				jwks_uri: clientInfo.jwksUri,
				contacts: clientInfo.contacts,
				grant_types: clientInfo.grantTypes,
				response_types: clientInfo.responseTypes,
				token_endpoint_auth_method: clientInfo.tokenEndpointAuthMethod,
				client_id_issued_at: Math.floor(Date.now() / 1000),
			}

			// Only include client_secret for confidential clients
			if (clientSecret) {
				response.client_secret = clientSecret
			}

			return NextResponse.json(response, { status: 201, headers: corsHeaders() })
		} catch (error) {
			return NextResponse.json(
				{
					error: "invalid_client_metadata",
					error_description: error instanceof Error ? error.message : "Invalid client metadata",
				},
				{ status: 400 },
			)
		}
	} catch (error) {
		console.error("Error handling client registration:", error)
		return NextResponse.json(
			{ error: "invalid_request", error_description: "Invalid JSON payload" },
			{ status: 400 },
		)
	}
}

// Basic validation functions
const validateStringField = (field: any): string | undefined => {
	if (field === undefined) {
		return undefined
	}
	if (typeof field !== "string") {
		throw new Error("Field must be a string")
	}
	return field
}

const validateStringArray = (arr: any): string[] | undefined => {
	if (arr === undefined) {
		return undefined
	}
	if (!Array.isArray(arr)) {
		throw new Error("Field must be an array")
	}

	// Validate all elements are strings
	for (const item of arr) {
		if (typeof item !== "string") {
			throw new Error("All array elements must be strings")
		}
	}

	return arr
}
