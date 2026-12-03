-- pending codes from the old flow have no device secret and cannot be claimed
DELETE FROM "cli_verifications";--> statement-breakpoint
ALTER TABLE "cli_verifications" ALTER COLUMN "completed" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "cli_verifications" ADD COLUMN "device_secret_hash" text NOT NULL;--> statement-breakpoint
-- existing container keys were session-capable "default" keys; restrict them to log ingestion
UPDATE "api_keys" SET "config_id" = 'instance', "permissions" = '{"logs":["create"]}'
WHERE "key" IN (
	SELECT translate(rtrim(encode(sha256(convert_to("api_key", 'UTF8')), 'base64'), '='), '+/', '-_')
	FROM "instances"
	WHERE "api_key" IS NOT NULL
);
