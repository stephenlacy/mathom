import { headers } from "next/headers"
import { redirect } from "next/navigation"
import { auth } from "@/lib/auth"
import {
	authRequestToParams,
	createConsentToken,
	createErrorRedirect,
	lookupClient,
	parseAuthParams,
	validateAuthorizationRequest,
} from "@/lib/oauth/helpers"
import { OauthAuthorize } from "./authorize"

export default async function AuthorizePage({
	searchParams,
}: {
	searchParams: Promise<{ [key: string]: string | string[] | undefined }>
}) {
	const raw = await searchParams
	const query = new URLSearchParams()
	for (const [k, v] of Object.entries(raw)) {
		const value = Array.isArray(v) ? v[0] : v
		if (value !== undefined) query.set(k, value)
	}
	const authRequest = parseAuthParams(query)

	const session = await auth.api.getSession({ headers: await headers() })
	if (!session?.user) {
		const back = `/oauth/authorize?${new URLSearchParams(authRequestToParams(authRequest))}`
		return redirect(`/sign-in?redirectTo=${encodeURIComponent(back)}`)
	}

	const validation = await validateAuthorizationRequest(authRequest)
	if (!validation.isValid) {
		if (!validation.redirectable) return <OauthAuthorize error={validation.description} />
		return redirect(
			createErrorRedirect(
				authRequest.redirectUri,
				validation.error,
				validation.description,
				authRequest.state,
			),
		)
	}

	const client = await lookupClient(authRequest.clientId)
	return (
		<OauthAuthorize
			clientName={client.clientName || `Client ${authRequest.clientId}`}
			scopes={authRequest.scope}
			fields={authRequestToParams(authRequest)}
			csrfToken={createConsentToken(session.session.id, authRequest)}
		/>
	)
}
