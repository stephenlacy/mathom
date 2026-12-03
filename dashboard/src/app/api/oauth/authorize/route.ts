import { type NextRequest, NextResponse } from "next/server"
import { auth } from "@/lib/auth"
import {
	type AuthRequest,
	authRequestToParams,
	completeAuthorization,
	createErrorRedirect,
	parseAuthParams,
	validateAuthorizationRequest,
	verifyConsentToken,
} from "@/lib/oauth/helpers"

const jsonError = (status: number, error: string, description: string) =>
	NextResponse.json({ error, error_description: description }, { status })

// Never issues a code: validates, then hands off to the consent page.
export async function GET(request: NextRequest) {
	const authRequest = parseAuthParams(request.nextUrl.searchParams)
	const validation = await validateAuthorizationRequest(authRequest)
	if (!validation.isValid) {
		if (!validation.redirectable) return jsonError(400, validation.error, validation.description)
		return NextResponse.redirect(
			createErrorRedirect(
				authRequest.redirectUri,
				validation.error,
				validation.description,
				authRequest.state,
			),
		)
	}
	const consent = new URL("/oauth/authorize", request.url)
	consent.search = new URLSearchParams(authRequestToParams(authRequest)).toString()
	return NextResponse.redirect(consent)
}

function isSameOrigin(request: NextRequest): boolean {
	const origin = request.headers.get("origin")
	const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host")
	if (!origin || !host) return false
	try {
		return new URL(origin).host === host
	} catch {
		return false
	}
}

const redirectTo = (url: string) => NextResponse.redirect(url, 303)

// Consent form submission from /oauth/authorize.
export async function POST(request: NextRequest) {
	if (!isSameOrigin(request)) return jsonError(403, "access_denied", "Cross-origin request")

	const session = await auth.api.getSession({ headers: request.headers })
	if (!session?.user?.id) return jsonError(401, "access_denied", "Not signed in")

	const form = await request.formData()
	const params = new URLSearchParams()
	for (const [k, v] of form.entries()) if (typeof v === "string") params.set(k, v)

	const authRequest: AuthRequest = parseAuthParams(params)
	if (!verifyConsentToken(session.session.id, authRequest, params.get("csrf_token") ?? "")) {
		return jsonError(403, "access_denied", "Invalid consent token")
	}

	const validation = await validateAuthorizationRequest(authRequest)
	if (!validation.isValid) {
		if (!validation.redirectable) return jsonError(400, validation.error, validation.description)
		return redirectTo(
			createErrorRedirect(
				authRequest.redirectUri,
				validation.error,
				validation.description,
				authRequest.state,
			),
		)
	}

	const decision = params.get("decision")
	if (decision === "deny") {
		return redirectTo(
			createErrorRedirect(
				authRequest.redirectUri,
				"access_denied",
				"The user denied the authorization request",
				authRequest.state,
			),
		)
	}
	if (decision !== "approve") return jsonError(400, "invalid_request", "Missing decision")

	const userId = session.user.id
	const result = await completeAuthorization({
		request: authRequest,
		userId,
		metadata: { authorized_at: new Date().toISOString(), client_id: authRequest.clientId },
		scope: authRequest.scope,
		props: { user_id: userId, scope: authRequest.scope },
	})
	return redirectTo(result.redirectTo)
}
