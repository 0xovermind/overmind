-- Data API keys for $OVHIVE holders (indexer agents/pro.ts issues them, partner.ts checks them). Only a hash
-- of the key is kept; the key itself is shown once. One live key per member. Additive only.
CREATE TABLE IF NOT EXISTS "data_api_keys" (
	"id" text PRIMARY KEY NOT NULL,
	"member_id" text NOT NULL,
	"key_hash" text NOT NULL,
	"prefix" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "data_api_keys_hash_idx" ON "data_api_keys" USING btree ("key_hash");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "data_api_keys_member_idx" ON "data_api_keys" USING btree ("member_id");
