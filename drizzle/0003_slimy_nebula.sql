CREATE TABLE "active_player_claims" (
	"user_id" text PRIMARY KEY NOT NULL,
	"match_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lobby_tokens" (
	"match_id" uuid PRIMARY KEY NOT NULL,
	"token_hash" char(64) NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lobby_tokens_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "lobby_tokens_hash_format" CHECK ("lobby_tokens"."token_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "callback_tokens" ADD COLUMN "expected_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "callback_tokens" ALTER COLUMN "expected_revision" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "callback_tokens" ADD COLUMN "result_json" jsonb;--> statement-breakpoint
ALTER TABLE "chat_installations" ADD COLUMN "bot_user_id" bigint;--> statement-breakpoint
ALTER TABLE "chat_installations" ADD COLUMN "bot_status" text DEFAULT 'left' NOT NULL;--> statement-breakpoint
ALTER TABLE "matches" ADD COLUMN "host_user_id" text;--> statement-breakpoint
ALTER TABLE "processed_updates" ADD COLUMN "result_code" text;--> statement-breakpoint
ALTER TABLE "processed_updates" ADD COLUMN "receipt_json" jsonb;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "dm_chat_id" bigint;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "display_name" text;--> statement-breakpoint
ALTER TABLE "active_player_claims" ADD CONSTRAINT "active_player_claims_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "active_player_claims" ADD CONSTRAINT "active_player_claims_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lobby_tokens" ADD CONSTRAINT "lobby_tokens_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "lobby_tokens_expires_at_idx" ON "lobby_tokens" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "matches" ADD CONSTRAINT "matches_host_user_id_users_id_fk" FOREIGN KEY ("host_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "matches_one_open_per_chat_idx" ON "matches" USING btree ("chat_id") WHERE "matches"."status" in ('LOBBY', 'ACTIVE');--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_dm_chat_id_unique" UNIQUE("dm_chat_id");--> statement-breakpoint
ALTER TABLE "callback_tokens" ADD CONSTRAINT "callback_tokens_revision_non_negative" CHECK ("callback_tokens"."expected_revision" >= 0);
