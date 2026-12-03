import { and, eq, gt } from "drizzle-orm"
import { headers } from "next/headers"
import { type NextRequest, NextResponse } from "next/server"
import { db } from "@/db/drizzle"
import { cliVerifications } from "@/db/schema"
import { getRequestSession } from "@/lib/auth"
import { isCliCode } from "@/lib/cli-verification"

// browser check that a code is valid before confirming; never returns the token
export async function GET(
	_request: NextRequest,
	{ params }: { params: Promise<{ code: string }> },
) {
	try {
		const session = await getRequestSession(await headers())
		if (!session?.user) {
			return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
		}

		const { code } = await params
		if (!isCliCode(code)) {
			return NextResponse.json({ error: "Invalid code" }, { status: 400 })
		}

		const [record] = await db
			.select({ completed: cliVerifications.completed })
			.from(cliVerifications)
			.where(and(eq(cliVerifications.code, code), gt(cliVerifications.expiresAt, new Date())))
			.limit(1)

		if (!record || record.completed) {
			return NextResponse.json({ error: "Code not found or expired" }, { status: 404 })
		}

		return NextResponse.json({ status: "pending" })
	} catch (error) {
		console.error("Error checking CLI verification:", error)
		return NextResponse.json({ error: "Internal server error" }, { status: 500 })
	}
}
