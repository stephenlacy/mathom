import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { defaultKeyHasher } from "@better-auth/api-key"
import { PGlite } from "@electric-sql/pglite"
import { sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/pglite"
import { migrate } from "drizzle-orm/pglite/migrator"
import { describe, expect, it } from "vitest"
import * as schema from "@/db/schema"

const TAG = "0014_cli_device_flow_instance_keys"

// migrations folder truncated to just before TAG
function migrationsBefore(tag: string) {
	const dir = mkdtempSync(join(tmpdir(), "migrations-"))
	cpSync("migrations", dir, { recursive: true })
	const journalPath = join(dir, "meta", "_journal.json")
	const journal = JSON.parse(readFileSync(journalPath, "utf8"))
	const idx = journal.entries.findIndex((e: { tag: string }) => e.tag === tag)
	journal.entries = journal.entries.slice(0, idx)
	writeFileSync(journalPath, JSON.stringify(journal))
	return dir
}

describe(TAG, () => {
	it("restricts existing container keys to the instance config and keeps user keys", async () => {
		const db = drizzle(new PGlite(), { schema })
		await migrate(db, { migrationsFolder: migrationsBefore(TAG) })

		const containerKey = "c".repeat(64)
		const userKey = "u".repeat(64)
		const {
			rows: [user],
		} = await db.execute<{ id: string }>(
			sql`INSERT INTO users (name, email, email_verified) VALUES ('t', 't@example.com', true) RETURNING id`,
		)
		for (const [key, perms] of [
			[containerKey, '{"logs":["create"]}'],
			[userKey, '{"logs":["read"]}'],
		]) {
			await db.execute(
				sql`INSERT INTO api_keys (key, user_id, permissions) VALUES (${await defaultKeyHasher(key)}, ${user.id}, ${perms})`,
			)
		}
		await db.execute(
			sql`INSERT INTO instances (user_id, runtime, name, cmd, args, status, slug, api_key) VALUES (${user.id}, '', 'srv', 'npx', '[]', 'pending', '', ${containerKey})`,
		)
		await db.execute(
			sql`INSERT INTO cli_verifications (code, access_token, created_at, expires_at) VALUES ('ABCDEF', 'leaked', now(), now() + interval '5 minutes')`,
		)

		await migrate(db, { migrationsFolder: "migrations" })

		const configOf = async (key: string) =>
			(
				await db.execute<{ config_id: string; permissions: string }>(
					sql`SELECT config_id, permissions FROM api_keys WHERE key = ${await defaultKeyHasher(key)}`,
				)
			).rows[0]
		expect(await configOf(containerKey)).toEqual({
			config_id: "instance",
			permissions: '{"logs":["create"]}',
		})
		expect((await configOf(userKey)).config_id).toBe("default")
		const { rows } = await db.execute(sql`SELECT * FROM cli_verifications`)
		expect(rows).toHaveLength(0)
	})
})
