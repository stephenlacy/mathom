ALTER TABLE "oauth_grants" ADD COLUMN "redirect_uri" text;--> statement-breakpoint
UPDATE "oauth_clients" SET "client_secret" = encode(sha256(convert_to("client_secret", 'UTF8')), 'hex') WHERE "client_secret" IS NOT NULL;
