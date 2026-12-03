// fixed-window in-memory limiter; per server process
export function createRateLimiter({ limit, windowMs }: { limit: number; windowMs: number }) {
	const windows = new Map<string, { count: number; resetAt: number }>()
	return (key: string) => {
		const now = Date.now()
		if (windows.size > 10_000) {
			for (const [k, w] of windows) if (w.resetAt <= now) windows.delete(k)
		}
		const current = windows.get(key)
		if (!current || current.resetAt <= now) {
			windows.set(key, { count: 1, resetAt: now + windowMs })
			return true
		}
		current.count++
		return current.count <= limit
	}
}

// rightmost x-forwarded-for entry is the one added by the closest proxy (or next itself)
export function clientIp(headers: Headers) {
	return headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() || "unknown"
}
