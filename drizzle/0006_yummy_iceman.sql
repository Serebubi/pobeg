CREATE TABLE "operator_audit_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"request_id" text NOT NULL,
	"action" text NOT NULL,
	"target_type" text,
	"target_id" text,
	"result_code" text NOT NULL,
	"authorized" boolean NOT NULL,
	"reason" text,
	"occurred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "operator_audit_request_id_not_empty" CHECK (length("operator_audit_events"."request_id") > 0),
	CONSTRAINT "operator_audit_action_not_empty" CHECK (length("operator_audit_events"."action") > 0),
	CONSTRAINT "operator_audit_result_code_not_empty" CHECK (length("operator_audit_events"."result_code") > 0)
);
--> statement-breakpoint
CREATE TABLE "runtime_controls" (
	"id" text PRIMARY KEY NOT NULL,
	"admissions_open" boolean DEFAULT true NOT NULL,
	"reason" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "operator_audit_occurred_at_idx" ON "operator_audit_events" USING btree ("occurred_at");--> statement-breakpoint
CREATE INDEX "operator_audit_action_idx" ON "operator_audit_events" USING btree ("action","occurred_at");