-- RH Radar partner data (Telegram calls, DEX promotions, multi-group re-notify signals), loaded from the partner
-- dataset (scripts/load-rhr.mjs) and later kept in sync from its API. Groups are anonymous ids by agreement:
-- never try to re-identify them. Do not redistribute the raw rows. Additive only.
CREATE TABLE IF NOT EXISTS "rhr_calls" (
	"event_id" text PRIMARY KEY NOT NULL,
	"token" text NOT NULL,
	"group_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"symbol" text,
	-- Market cap at the call when RH Radar verified it; otherwise the unverified legacy value (see mc_status).
	"mc_usd" numeric,
	"mc_verified" boolean DEFAULT false NOT NULL,
	"mc_status" text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "rhr_calls_token_at_idx" ON "rhr_calls" USING btree ("token", "at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "rhr_calls_at_idx" ON "rhr_calls" USING btree ("at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "rhr_promos" (
	"event_id" text PRIMARY KEY NOT NULL,
	"token" text NOT NULL,
	"type" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"mc_usd" numeric
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "rhr_promos_token_at_idx" ON "rhr_promos" USING btree ("token", "at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "rhr_renotify" (
	"event_id" text PRIMARY KEY NOT NULL,
	"token" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"groups" integer,
	"calls" integer,
	"mc_usd" numeric
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "rhr_renotify_token_at_idx" ON "rhr_renotify" USING btree ("token", "at");
