import { boolean, pgTable, text, timestamp } from "drizzle-orm/pg-core"

export const cliVerifications = pgTable("cli_verifications", {
	code: text("code").primaryKey(),
	// sha256 of the secret only the creating CLI holds; required to claim the token
	deviceSecretHash: text("device_secret_hash").notNull(),
	accessToken: text("access_token"),
	createdAt: timestamp("created_at").notNull(),
	expiresAt: timestamp("expires_at").notNull(),
	completed: boolean("completed").notNull().default(false),
})
