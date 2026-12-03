import { PGlite } from "@electric-sql/pglite"
import { drizzle } from "drizzle-orm/pglite"
import { migrate } from "drizzle-orm/pglite/migrator"
import * as schema from "@/db/schema"

// in-memory postgres with the real migrations, used via vi.mock("@/db/drizzle")
export async function createTestDb() {
	const db = drizzle(new PGlite(), { schema })
	await migrate(db, { migrationsFolder: "migrations" })
	return { db }
}
