import { focusManager, MutationObserver, QueryClient, QueryObserver } from "@tanstack/react-query"
import { afterEach, expect, it, vi } from "vitest"
import { completeCliAuthOptions, verifyCliCodeOptions } from "./use-cli-auth"

afterEach(() => vi.unstubAllGlobals())

it("confirming a code does not turn the page into an invalid-code error", async () => {
	// the status check 404s once the code is completed
	let completed = false
	const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
		if (url.endsWith("/complete") && init?.method === "POST") {
			completed = true
			return Response.json({ success: true })
		}
		return completed
			? Response.json({ error: "Code not found or expired" }, { status: 404 })
			: Response.json({ status: "pending" })
	})
	vi.stubGlobal("fetch", fetchMock)

	const client = new QueryClient()
	client.mount()
	const status = new QueryObserver(client, verifyCliCodeOptions("ABCD2345"))
	const unsubscribe = status.subscribe(() => {})
	await vi.waitFor(() => expect(status.getCurrentResult().isSuccess).toBe(true))

	await new MutationObserver(client, completeCliAuthOptions()).mutate("ABCD2345")
	await new Promise((r) => setTimeout(r, 20))
	expect(status.getCurrentResult().isError).toBe(false)

	// returning to the tab must not re-check the consumed code either
	focusManager.setFocused(false)
	focusManager.setFocused(true)
	await new Promise((r) => setTimeout(r, 20))
	expect(status.getCurrentResult().isError).toBe(false)
	unsubscribe()
})
