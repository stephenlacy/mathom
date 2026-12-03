import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto"
import { lt } from "drizzle-orm"
import { db } from "@/db/drizzle"
import { cliVerifications } from "@/db/schema"

export const CLI_CODE_TTL_MS = 5 * 60 * 1000
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
const CODE_LENGTH = 8

export const isCliCode = (code: unknown): code is string =>
	typeof code === "string" && code.length === CODE_LENGTH && /^[A-Z0-9]+$/.test(code)

export const generateCliCode = () =>
	Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("")

export const generateDeviceSecret = () => randomBytes(32).toString("base64url")

export const hashDeviceSecret = (secret: string) =>
	createHash("sha256").update(secret).digest("hex")

export const deviceSecretMatches = (secret: string, storedHash: string) =>
	timingSafeEqual(Buffer.from(hashDeviceSecret(secret), "hex"), Buffer.from(storedHash, "hex"))

export const purgeExpiredCliVerifications = () =>
	db.delete(cliVerifications).where(lt(cliVerifications.expiresAt, new Date()))
