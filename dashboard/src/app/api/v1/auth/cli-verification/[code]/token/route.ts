import { and, eq, gt, isNotNull } from "drizzle-orm"
import { type NextRequest, NextResponse } from "next/server"
import { z } from "zod"
import { db } from "@/db/drizzle"
import { cliVerifications } from "@/db/schema"
import { deviceSecretMatches, isCliCode } from "@/lib/cli-verification"
import { clientIp, createRateLimiter } from "@/lib/rate-limit"

const allowPollForCode = createRateLimiter({ limit: 40, windowMs: 60_000 })
const allowPollForIp = createRateLimiter({ limit: 120, windowMs: 60_000 })

const PollInput = z.object({ deviceSecret: z.string().min(1) })

// CLI polling: returns the API key once to the holder of the device secret, then deletes the row
export async function POST(
	request: NextRequest,
	{ params }: { params: Promise<{ code: string }> },
) {
	const { code } = await params
	if (!isCliCode(code)) {
		return NextResponse.json({ error: "Invalid code" }, { status: 400 })
	}
	if (!allowPollForCode(code) || !allowPollForIp(clientIp(request.headers))) {
		return NextResponse.json({ error: "Too many requests" }, { status: 429 })
	}

	const parsed = PollInput.safeParse(await request.json().catch(() => null))
	if (!parsed.success) {
		return NextResponse.json({ error: "Invalid request body" }, { status: 400 })
	}

	try {
		const [record] = await db
			.select()
			.from(cliVerifications)
			.where(and(eq(cliVerifications.code, code), gt(cliVerifications.expiresAt, new Date())))
			.limit(1)
		if (!record) {
			return NextResponse.json({ error: "Code not found or expired" }, { status: 404 })
		}
		if (!deviceSecretMatches(parsed.data.deviceSecret, record.deviceSecretHash)) {
			return NextResponse.json({ error: "Invalid device secret" }, { status: 401 })
		}
		if (!record.accessToken) {
			return NextResponse.json({ status: "pending" }, { status: 202 })
		}

		// delete-returning makes the hand-off single use even under concurrent polls
		const [claimed] = await db
			.delete(cliVerifications)
			.where(and(eq(cliVerifications.code, code), isNotNull(cliVerifications.accessToken)))
			.returning()
		if (!claimed) {
			return NextResponse.json({ error: "Code not found or expired" }, { status: 404 })
		}

		return NextResponse.json({ accessToken: claimed.accessToken })
	} catch (error) {
		console.error("Error polling CLI verification:", error)
		return NextResponse.json({ error: "Internal server error" }, { status: 500 })
	}
}
