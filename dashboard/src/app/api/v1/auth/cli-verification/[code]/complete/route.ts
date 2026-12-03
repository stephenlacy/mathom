import { and, eq, gt } from "drizzle-orm"
import { headers } from "next/headers"
import { type NextRequest, NextResponse } from "next/server"
import { db } from "@/db/drizzle"
import { cliVerifications } from "@/db/schema"
import { auth, getRequestSession } from "@/lib/auth"
import { isCliCode } from "@/lib/cli-verification"

export async function POST(
	_request: NextRequest,
	{ params }: { params: Promise<{ code: string }> },
) {
	try {
		const { code } = await params
		if (!isCliCode(code)) {
			return NextResponse.json({ error: "Invalid code" }, { status: 400 })
		}

		const session = await getRequestSession(await headers())
		if (!session?.user) {
			return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
		}

		const [existing] = await db
			.select({ completed: cliVerifications.completed })
			.from(cliVerifications)
			.where(and(eq(cliVerifications.code, code), gt(cliVerifications.expiresAt, new Date())))
			.limit(1)
		if (!existing) {
			return NextResponse.json({ error: "Code not found or expired" }, { status: 404 })
		}

		// claim atomically so concurrent confirms cannot issue two keys
		const [claimed] = await db
			.update(cliVerifications)
			.set({ completed: true })
			.where(
				and(
					eq(cliVerifications.code, code),
					eq(cliVerifications.completed, false),
					gt(cliVerifications.expiresAt, new Date()),
				),
			)
			.returning()
		if (!claimed) {
			return NextResponse.json({ error: "Code already used" }, { status: 409 })
		}

		const apiKeyResult = await auth.api.createApiKey({
			body: {
				name: `cli:${new Date().toISOString()}`,
				userId: session.user.id,
				expiresIn: 60 * 60 * 24 * 90, // 90 days
			},
		})

		await db
			.update(cliVerifications)
			.set({ accessToken: apiKeyResult.key })
			.where(eq(cliVerifications.code, code))

		return NextResponse.json({ success: true })
	} catch (error) {
		console.error("Error completing CLI verification:", error)
		return NextResponse.json({ error: "Internal server error" }, { status: 500 })
	}
}
