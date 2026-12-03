export type LoginDeps = {
	apiUrl: string
	fetch: typeof globalThis.fetch
	openBrowser: (url: string) => void
	display: (code: string) => void
	sleep: (ms: number) => Promise<void>
}

const POLL_INTERVAL_MS = 2000
// server codes live 5 minutes
const MAX_POLLS = 150

// device flow: the server issues the code; only this process holds the device secret
export async function login({ apiUrl, fetch, openBrowser, display, sleep }: LoginDeps) {
	const created = await fetch(`${apiUrl}/auth/cli-verification`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: "{}",
	})
	if (!created.ok) {
		throw new Error(`Failed to create verification: ${created.status}`)
	}
	const { code, deviceSecret } = (await created.json()) as { code: string; deviceSecret: string }

	display(code)
	const baseUrl = apiUrl.replace(/\/api\/v1\/?$/, "")
	openBrowser(`${baseUrl}/cli?code=${encodeURIComponent(code)}`)

	for (let i = 0; i < MAX_POLLS; i++) {
		let res: Response | null = null
		try {
			res = await fetch(`${apiUrl}/auth/cli-verification/${encodeURIComponent(code)}/token`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ deviceSecret }),
			})
		} catch {
			// transient network error: keep polling
		}
		if (res?.status === 200) {
			const { accessToken } = (await res.json()) as { accessToken: string }
			return accessToken
		}
		if (res?.status === 404) {
			throw new Error("Verification code expired")
		}
		if (res && res.status !== 202 && res.status !== 429) {
			throw new Error(`Verification failed: ${res.status}`)
		}
		await sleep(POLL_INTERVAL_MS)
	}

	throw new Error("Authentication timeout after 5 minutes")
}
