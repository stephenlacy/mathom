const hasUnsafeChar = (s: string) =>
	[...s].some((c) => c === "\\" || c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)

// Returns redirectTo only if it is a same-origin path, else "/".
export function safeRedirectPath(redirectTo: string | null | undefined): string {
	if (!redirectTo || !/^\/(?!\/)/.test(redirectTo) || hasUnsafeChar(redirectTo)) return "/"
	return redirectTo
}
