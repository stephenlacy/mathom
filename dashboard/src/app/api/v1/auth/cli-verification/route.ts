import { type NextRequest, NextResponse } from "next/server"
import { db } from "@/db/drizzle"
import { cliVerifications } from "@/db/schema"
import {
	CLI_CODE_TTL_MS,
	generateCliCode,
	generateDeviceSecret,
	hashDeviceSecret,
	purgeExpiredCliVerifications,
} from "@/lib/cli-verification"
import { clientIp, createRateLimiter } from "@/lib/rate-limit"

const allowCreate = createRateLimiter({ limit: 10, windowMs: 60_000 })

// starts a CLI login: the code is shown to the user, the device secret stays with the CLI
export async function POST(request: NextRequest) {
	if (!allowCreate(clientIp(request.headers))) {
		return NextResponse.json({ error: "Too many requests" }, { status: 429 })
	}
	try {
		await purgeExpiredCliVerifications()

		const code = generateCliCode()
		const deviceSecret = generateDeviceSecret()
		const expiresAt = new Date(Date.now() + CLI_CODE_TTL_MS)

		await db.insert(cliVerifications).values({
			code,
			deviceSecretHash: hashDeviceSecret(deviceSecret),
			createdAt: new Date(),
			expiresAt,
		})

		return NextResponse.json({ code, deviceSecret, expiresAt }, { status: 201 })
	} catch (error) {
		console.error("Error creating CLI verification:", error)
		return NextResponse.json({ error: "Internal server error" }, { status: 500 })
	}
}
