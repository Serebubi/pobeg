CREATE TABLE "action_receipts" (
	"action_id" uuid PRIMARY KEY NOT NULL,
	"match_id" uuid NOT NULL,
	"result_code" text NOT NULL,
	"receipt_json" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "callback_tokens" (
	"token" text PRIMARY KEY NOT NULL,
	"match_id" uuid NOT NULL,
	"actor_id" text NOT NULL,
	"action_template" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "callback_tokens_length" CHECK (octet_length("callback_tokens"."token") between 1 and 64)
);
--> statement-breakpoint
CREATE TABLE "chat_installations" (
	"chat_id" bigint PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"permission_snapshot" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "content_bundles" (
	"version" text PRIMARY KEY NOT NULL,
	"hash" char(64) NOT NULL,
	"manifest_json" jsonb NOT NULL,
	"active" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "content_bundles_hash_format" CHECK ("content_bundles"."hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "game_events" (
	"event_id" uuid NOT NULL,
	"match_id" uuid NOT NULL,
	"sequence" integer NOT NULL,
	"revision" integer NOT NULL,
	"type" text NOT NULL,
	"actor_player_id" text,
	"target_player_id" text,
	"audience" text NOT NULL,
	"payload" jsonb NOT NULL,
	"causal_parent_id" uuid,
	"occurred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "game_events_match_id_sequence_pk" PRIMARY KEY("match_id","sequence"),
	CONSTRAINT "game_events_sequence_positive" CHECK ("game_events"."sequence" > 0),
	CONSTRAINT "game_events_revision_positive" CHECK ("game_events"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "match_players" (
	"match_id" uuid NOT NULL,
	"player_id" text NOT NULL,
	"user_id" text NOT NULL,
	"slot" integer NOT NULL,
	"public_state" jsonb NOT NULL,
	"secret_json" jsonb NOT NULL,
	CONSTRAINT "match_players_match_id_player_id_pk" PRIMARY KEY("match_id","player_id"),
	CONSTRAINT "match_players_slot_positive" CHECK ("match_players"."slot" > 0)
);
--> statement-breakpoint
CREATE TABLE "matches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"chat_id" bigint NOT NULL,
	"status" text NOT NULL,
	"phase" text,
	"revision" integer NOT NULL,
	"deadline_at" timestamp with time zone,
	"state_json" jsonb NOT NULL,
	"bundle_version" text NOT NULL,
	"content_hash" char(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "matches_revision_non_negative" CHECK ("matches"."revision" >= 0),
	CONSTRAINT "matches_content_hash_format" CHECK ("matches"."content_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"match_id" uuid NOT NULL,
	"dedupe_key" text NOT NULL,
	"audience" text NOT NULL,
	"method" text NOT NULL,
	"payload" jsonb NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbox_attempts_non_negative" CHECK ("outbox"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "processed_updates" (
	"telegram_update_id" bigint PRIMARY KEY NOT NULL,
	"action_id" uuid NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "profiles" (
	"user_id" text PRIMARY KEY NOT NULL,
	"counters_json" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scheduled_jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"match_id" uuid NOT NULL,
	"expected_revision" integer NOT NULL,
	"phase" text NOT NULL,
	"run_at" timestamp with time zone NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scheduled_jobs_attempts_non_negative" CHECK ("scheduled_jobs"."attempts" >= 0),
	CONSTRAINT "scheduled_jobs_revision_non_negative" CHECK ("scheduled_jobs"."expected_revision" >= 0)
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"telegram_user_id" bigint,
	"locale" text DEFAULT 'ru' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"anonymized_at" timestamp with time zone,
	CONSTRAINT "users_telegram_user_id_unique" UNIQUE("telegram_user_id"),
	CONSTRAINT "users_locale_not_empty" CHECK (length("users"."locale") > 0)
);
--> statement-breakpoint
ALTER TABLE "action_receipts" ADD CONSTRAINT "action_receipts_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "callback_tokens" ADD CONSTRAINT "callback_tokens_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "callback_tokens" ADD CONSTRAINT "callback_tokens_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_events" ADD CONSTRAINT "game_events_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "match_players" ADD CONSTRAINT "match_players_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "match_players" ADD CONSTRAINT "match_players_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "matches" ADD CONSTRAINT "matches_chat_id_chat_installations_chat_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chat_installations"("chat_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "matches" ADD CONSTRAINT "matches_bundle_version_content_bundles_version_fk" FOREIGN KEY ("bundle_version") REFERENCES "public"."content_bundles"("version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profiles" ADD CONSTRAINT "profiles_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduled_jobs" ADD CONSTRAINT "scheduled_jobs_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "action_receipts_match_id_idx" ON "action_receipts" USING btree ("match_id");--> statement-breakpoint
CREATE INDEX "callback_tokens_match_actor_idx" ON "callback_tokens" USING btree ("match_id","actor_id");--> statement-breakpoint
CREATE UNIQUE INDEX "content_bundles_one_active_idx" ON "content_bundles" USING btree ("active") WHERE "content_bundles"."active";--> statement-breakpoint
CREATE UNIQUE INDEX "game_events_event_id_idx" ON "game_events" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "game_events_match_revision_idx" ON "game_events" USING btree ("match_id","revision");--> statement-breakpoint
CREATE UNIQUE INDEX "match_players_match_user_idx" ON "match_players" USING btree ("match_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "match_players_match_slot_idx" ON "match_players" USING btree ("match_id","slot");--> statement-breakpoint
CREATE INDEX "match_players_user_id_idx" ON "match_players" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "matches_chat_id_idx" ON "matches" USING btree ("chat_id");--> statement-breakpoint
CREATE INDEX "matches_phase_deadline_idx" ON "matches" USING btree ("phase","deadline_at");--> statement-breakpoint
CREATE UNIQUE INDEX "outbox_dedupe_key_idx" ON "outbox" USING btree ("dedupe_key");--> statement-breakpoint
CREATE INDEX "outbox_pending_idx" ON "outbox" USING btree ("available_at","id") WHERE "outbox"."sent_at" is null;--> statement-breakpoint
CREATE INDEX "scheduled_jobs_due_idx" ON "scheduled_jobs" USING btree ("run_at","id");--> statement-breakpoint
CREATE INDEX "scheduled_jobs_match_revision_idx" ON "scheduled_jobs" USING btree ("match_id","expected_revision");