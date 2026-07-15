CREATE TABLE "match_debriefs" (
	"match_id" uuid PRIMARY KEY NOT NULL,
	"projection_json" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "profile_match_applications" (
	"match_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"delta_json" jsonb NOT NULL,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "profile_match_applications_match_id_user_id_pk" PRIMARY KEY("match_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "match_debriefs" ADD CONSTRAINT "match_debriefs_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profile_match_applications" ADD CONSTRAINT "profile_match_applications_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profile_match_applications" ADD CONSTRAINT "profile_match_applications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "profile_match_applications_user_id_idx" ON "profile_match_applications" USING btree ("user_id");