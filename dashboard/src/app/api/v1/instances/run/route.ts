import { defaultKeyHasher } from "@better-auth/api-key"
import { and, eq } from "drizzle-orm"
import { headers } from "next/headers"
import { NextResponse } from "next/server"
import { z } from "zod"
import { db } from "@/db/drizzle"
import { apiKeys, instances } from "@/db/schema"
import type { Instance } from "@/db/schema/instances"
import { API_KEY_CONFIG, auth } from "@/lib/auth"

const MATHOM_RUNTIME = process.env.MATHOM_RUNTIME
const MATHOM_RUNTIME_URL = process.env.MATHOM_RUNTIME_URL!
const DOCKER_IMAGES = {
	generic: "",
	node: process.env.NODE_DOCKER_IMAGE || "ghcr.io/stephenlacy/mathom/mathom-proxy:main",
}

const RequestInput = z.object({
	name: z.string(),
	cmd: z.string().optional(),
	args: z.array(z.string()).optional().default([]),
	runtime: z.enum(["node", "python", "bash"]).optional(),
	image: z.string().optional(),
	env: z.record(z.string(), z.string()).optional(),
})

export const POST = async (req: Request) => {
	try {
		const session = await auth.api.getSession({ headers: await headers() })
		if (!session?.user) {
			return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
		}

		let body: unknown
		try {
			const contentLength = req.headers.get("content-length")
			if (contentLength === "0" || !contentLength) {
				return NextResponse.json({ error: "Empty request body" }, { status: 400 })
			}
			body = await req.json()
		} catch {
			return NextResponse.json({ error: "Invalid JSON in request body" }, { status: 400 })
		}

		let parsedInput: z.infer<typeof RequestInput>
		try {
			parsedInput = RequestInput.parse(body)
		} catch (parseError) {
			console.error("Zod parse error:", parseError)
			return NextResponse.json({ error: "Invalid request body" }, { status: 400 })
		}

		const { name, image, cmd, args, env } = await getContainerDetails(parsedInput)

		const server = await createOrUpdateServer(name, cmd, args, session.user.id, image, env)

		const run = await getRuntime(server).catch((e) => {
			console.error("getRuntime error:", e)
			return null
		})

		if (!run) {
			return NextResponse.json(
				{
					error: "Container runtime offline",
				},
				{
					status: 500,
				},
			)
		}

		return NextResponse.json({
			id: server.id,
			uri: run.url,
		})
	} catch (e) {
		// Check if it's an API key error
		if (e instanceof Error && e.message.includes("Invalid API key")) {
			return NextResponse.json({ error: "Invalid API key" }, { status: 401 })
		}

		// Generic error response
		return NextResponse.json({ error: "Internal server error" }, { status: 500 })
	}
}

// podrift /run accepts only the instance's own enabled "instance" key
const getRuntime = async (instance: Instance): Promise<{ url: string }> => {
	if (!instance.apiKey) {
		throw new Error("instance has no api key")
	}
	// local docker runtime
	if (MATHOM_RUNTIME === "docker") {
		const res = await fetch(`${MATHOM_RUNTIME_URL}/run`, {
			method: "POST",
			body: JSON.stringify(instance),
			headers: {
				"Content-Type": "application/json",
				"x-api-key": instance.apiKey,
			},
		})
		const body = await res.json()
		if (!res.ok) {
			throw new Error(`runtime /run failed: ${res.status} ${JSON.stringify(body)}`)
		}
		return {
			url: body.url,
		}
	}
	throw new Error("No runtime specified")
}

// instance keys live under the "instance" config: podrift /run auth only, never a session
const createInstanceKey = async (userId: string) => {
	const created = await auth.api.createApiKey({
		body: {
			configId: API_KEY_CONFIG.instance,
			name: "instance",
			userId,
		},
	})
	return created.key
}

// rotate legacy "default" keys and any key podrift would reject (disabled, other owner)
const needsNewKey = async (apiKey: string | null, userId: string) => {
	if (!apiKey) return true
	const row = await db.query.apiKeys.findFirst({
		where: eq(apiKeys.key, await defaultKeyHasher(apiKey)),
	})
	if (row?.configId === API_KEY_CONFIG.instance && row.enabled === true && row.userId === userId)
		return false
	if (row) await db.delete(apiKeys).where(eq(apiKeys.id, row.id))
	return true
}

const createOrUpdateServer = async (
	name: string,
	cmd: string,
	args: string[],
	userId: string,
	runtime: string,
	env?: Record<string, string>,
) => {
	const [existing] = await db
		.select()
		.from(instances)
		.where(and(eq(instances.userId, userId), eq(instances.name, name), eq(instances.args, args)))
		.execute()

	if (existing) {
		const update: Partial<Instance> = {}
		// Compare env to see if it changed
		const existingEnv = existing.env as Record<string, string> | null
		if (JSON.stringify(existingEnv || {}) !== JSON.stringify(env || {})) {
			update.env = env || {}
		}
		if (await needsNewKey(existing.apiKey, existing.userId)) {
			update.apiKey = await createInstanceKey(userId)
		}
		if (Object.keys(update).length === 0) {
			return existing
		}
		const [updated] = await db
			.update(instances)
			.set(update)
			.where(eq(instances.id, existing.id))
			.returning()
		return updated
	}

	const [created] = await db
		.insert(instances)
		.values({
			userId,
			runtime,
			name,
			cmd,
			args,
			env: env || undefined,
			slug: "",
			status: "pending",
			apiKey: await createInstanceKey(userId),
		})
		.returning()

	return created
}

const getContainerDetails = async (input: z.infer<typeof RequestInput>) => {
	// if image is provided
	if (input.image) {
		return {
			...input,
			cmd: input.cmd || "",
			image: input.image,
		}
	}
	// binaries like npx, uvx
	if (input.cmd) {
		return {
			...input,
			cmd: input.cmd!,
			image: DOCKER_IMAGES.generic,
		}
	}
	// default node
	return {
		...input,
		cmd: "npx",
		image: DOCKER_IMAGES.node,
	}
}
