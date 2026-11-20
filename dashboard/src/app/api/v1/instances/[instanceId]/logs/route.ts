import { defaultKeyHasher } from "@better-auth/api-key"
import { and, desc, eq, or } from "drizzle-orm"
import { headers } from "next/headers"
import { NextResponse } from "next/server"
import { z } from "zod"
import { db } from "@/db/drizzle"
import { apiKeys, instanceLogs, instances } from "@/db/schema"
import { auth } from "@/lib/auth"

const LogIngestionInput = z.object({
	level: z.enum(["info", "error", "debug", "warn"]).default("info"),
	message: z.string(),
	timestamp: z.string().optional(),
	logType: z.enum(["mcp_stdout", "mcp_stderr", "cmd_log", "mcp_stdin"]).optional(),
})

const LogsQueryInput = z.object({
	logType: z
		.enum(["mcp_stdout", "mcp_stderr", "cmd_log", "mcp_stdin", "mcp"])
		.optional()
		.default("cmd_log"),
	level: z.enum(["info", "error", "debug", "warn"]).optional(),
	limit: z.coerce.number().min(1).max(1000).optional().default(100),
	offset: z.coerce.number().min(0).optional().default(0),
})

function parseProcessEvent(message: string) {
	try {
		return JSON.parse(message)
	} catch {
		return null
	}
}

export const POST = async (
	req: Request,
	{ params }: { params: Promise<{ instanceId: string }> },
) => {
	const headersList = await headers()

	// Check for API key authentication first
	const apiKeyHeader = headersList.get("authorization")?.replace("Bearer ", "")
	if (apiKeyHeader) {
		// Directly query the API key from database to avoid per-log usage writes;
		// api_keys.key stores the better-auth hash, not the raw key
		const apiKey = await db.query.apiKeys.findFirst({
			where: eq(apiKeys.key, await defaultKeyHasher(apiKeyHeader)),
		})

		if (
			!apiKey ||
			apiKey.enabled === false ||
			(apiKey.expiresAt && new Date(apiKey.expiresAt) < new Date())
		) {
			return NextResponse.json({ error: "Invalid API key or expired" }, { status: 401 })
		}

		const userId = apiKey.userId
		const { instanceId } = await params

		const instance = await db.query.instances.findFirst({
			where: and(eq(instances.id, instanceId), eq(instances.userId, userId)),
		})

		if (!instance) {
			return NextResponse.json({ error: "Instance not found" }, { status: 404 })
		}

		const body = await req.json()
		const { level, message, timestamp, logType } = LogIngestionInput.parse(body)

		const logEntry = await db
			.insert(instanceLogs)
			.values({
				instanceId,
				level,
				message,
				timestamp: timestamp ? new Date(timestamp) : new Date(),
				logType: logType || "cmd_log",
			})
			.returning()

		// Update instance status based on process events or log activity
		const processEvent = parseProcessEvent(message)
		const statusUpdate = processEvent?.event ? getStatusFromProcessEvent(processEvent) : null

		if (statusUpdate) {
			await db.update(instances).set(statusUpdate).where(eq(instances.id, instanceId))
		} else if (instance.status !== "running") {
			await db.update(instances).set({ status: "running" }).where(eq(instances.id, instanceId))
		}

		return NextResponse.json(logEntry[0])
	}

	// Fall back to session-based authentication
	const session = await auth.api.getSession({
		headers: headersList,
	})
	if (!session?.user) {
		return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
	}

	const { instanceId } = await params

	// Verify user owns this instance
	const instance = await db.query.instances.findFirst({
		where: and(eq(instances.id, instanceId), eq(instances.userId, session.user.id)),
	})

	if (!instance) {
		return NextResponse.json({ error: "Instance not found" }, { status: 404 })
	}

	const body = await req.json()
	const { level, message, timestamp, logType } = LogIngestionInput.parse(body)

	// Parse process events from the message to update instance status
	const processEvent = parseProcessEvent(message)

	// Insert the log entry
	const logEntry = await db
		.insert(instanceLogs)
		.values({
			instanceId,
			level,
			message,
			timestamp: timestamp ? new Date(timestamp) : new Date(),
			logType: logType || "cmd_log",
		})
		.returning()

	// Update instance status based on process events or log activity
	const statusUpdate = processEvent?.event ? getStatusFromProcessEvent(processEvent) : null

	if (statusUpdate) {
		await db.update(instances).set(statusUpdate).where(eq(instances.id, instanceId))
	} else if (instance.status !== "running") {
		// If instance is not running we have logs mark it as running
		await db.update(instances).set({ status: "running" }).where(eq(instances.id, instanceId))
	}

	return NextResponse.json(logEntry[0])
}

function getStatusFromProcessEvent(
	processEvent: any,
): { status: string; exitCode?: string } | null {
	switch (processEvent.event) {
		case "process_start":
			return { status: "running" }

		case "process_exit": {
			const exitCode = processEvent.signal_number?.toString() || processEvent.exit_code?.toString()
			return exitCode ? { status: "exited", exitCode } : { status: "exited" }
		}

		case "signal_received":
			return processEvent.action === "shutting_down" ? { status: "exited" } : null

		default:
			return null
	}
}

export const GET = async (
	req: Request,
	{ params }: { params: Promise<{ instanceId: string }> },
) => {
	const session = await auth.api.getSession({
		headers: await headers(),
	})
	if (!session?.user) {
		return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
	}

	const { instanceId } = await params
	const { searchParams } = new URL(req.url)

	const queryParams = LogsQueryInput.parse({
		logType: searchParams.get("logType") || undefined,
		level: searchParams.get("level") || undefined,
		limit: searchParams.get("limit") || undefined,
		offset: searchParams.get("offset") || undefined,
	})

	// Verify user owns this instance
	const instance = await db.query.instances.findFirst({
		where: and(eq(instances.id, instanceId), eq(instances.userId, session.user.id)),
	})

	if (!instance) {
		return NextResponse.json({ error: "Instance not found" }, { status: 404 })
	}

	// Build the where clause
	let whereClause = and(eq(instanceLogs.instanceId, instanceId))

	// Handle special 'mcp' logType that includes both mcp_stdout and mcp_stderr
	if (queryParams.logType === "mcp") {
		whereClause = and(
			whereClause,
			or(
				eq(instanceLogs.logType, "mcp_stdout"),
				eq(instanceLogs.logType, "mcp_stderr"),
				eq(instanceLogs.logType, "mcp_stdin"),
			),
		)
	} else {
		whereClause = and(whereClause, eq(instanceLogs.logType, queryParams.logType))
	}

	if (queryParams.level) {
		whereClause = and(whereClause, eq(instanceLogs.level, queryParams.level))
	}

	const logs = await db
		.select()
		.from(instanceLogs)
		.where(whereClause)
		.orderBy(desc(instanceLogs.timestamp))
		.limit(queryParams.limit)
		.offset(queryParams.offset)

	return NextResponse.json(logs)
}
