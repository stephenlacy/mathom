import { type NextRequest, NextResponse } from "next/server"
import { auth } from "./lib/auth"
import { safeRedirectPath } from "./lib/oauth/redirect"

// keeps the query so /cli?code=... survives sign-in
function createSignInRedirect(request: NextRequest) {
	const signInUrl = new URL("/sign-in", request.url)
	signInUrl.searchParams.set("redirectTo", request.nextUrl.pathname + request.nextUrl.search)
	return NextResponse.redirect(signInUrl)
}

export async function proxy(request: NextRequest) {
	const { pathname } = request.nextUrl

	// Handle page routes
	const isAuthPage = pathname.startsWith("/sign-in") || pathname.startsWith("/sign-up")
	const isProtectedRoute = pathname.startsWith("/dash") || pathname === "/" || pathname === "/cli"

	try {
		const session = await auth.api.getSession({ headers: request.headers })
		const isAuthenticated = !!session?.user

		// Redirect authenticated users away from auth pages
		if (isAuthenticated && isAuthPage) {
			const redirectTo = request.nextUrl.searchParams.get("redirectTo")
			const destination = safeRedirectPath(redirectTo)
			return NextResponse.redirect(new URL(destination, request.url))
		}

		// Redirect unauthenticated users to sign-in for protected routes
		if (!isAuthenticated && isProtectedRoute) {
			return createSignInRedirect(request)
		}

		return NextResponse.next()
	} catch {
		// If auth check fails, redirect to sign-in for protected routes
		if (isProtectedRoute) {
			return createSignInRedirect(request)
		}
		return NextResponse.next()
	}
}

export const config = {
	// API routes authenticate themselves and set their own CORS (OAuth endpoints only)
	matcher: ["/", "/dash/:path*", "/cli", "/sign-in", "/sign-up"],
}
