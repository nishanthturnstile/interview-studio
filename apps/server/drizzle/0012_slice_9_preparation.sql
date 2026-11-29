CREATE TYPE "public"."preparation_state" AS ENUM('queued', 'generating', 'ready', 'failed', 'source_changed', 'unavailable', 'retired');--> statement-breakpoint
CREATE TYPE "public"."preparation_task" AS ENUM('profile', 'skills', 'questions');--> statement-breakpoint
CREATE TABLE "preparation_proposal" (
	"request_id" uuid PRIMARY KEY NOT NULL,
	"content" jsonb NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "preparation_receipt" (
	"actor_id" text NOT NULL,
	"task" "preparation_task" NOT NULL,
	"scope_id" uuid NOT NULL,
	"command_id" uuid NOT NULL,
	"intent" text NOT NULL,
	"request_id" uuid NOT NULL,
	"accepted_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "preparation_receipt_actor_id_task_scope_id_command_id_pk" PRIMARY KEY("actor_id","task","scope_id","command_id")
);
--> statement-breakpoint
CREATE TABLE "preparation_request" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"correlation_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"task" "preparation_task" NOT NULL,
	"scope_id" uuid NOT NULL,
	"drive_id" uuid NOT NULL,
	"candidate_id" uuid,
	"round_id" uuid,
	"requester_id" text NOT NULL,
	"fingerprint" text NOT NULL,
	"source_versions" jsonb NOT NULL,
	"model" text NOT NULL,
	"prompt_version" integer NOT NULL,
	"schema_version" integer NOT NULL,
	"limited" boolean NOT NULL,
	"status" "preparation_state" DEFAULT 'queued' NOT NULL,
	"reason" text,
	"claim" uuid,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp (3) with time zone,
	CONSTRAINT "preparation_request_typed_scope" CHECK (
		("preparation_request"."task" = 'skills' and "preparation_request"."scope_id" = "preparation_request"."drive_id" and "preparation_request"."candidate_id" is null and "preparation_request"."round_id" is null)
		or ("preparation_request"."task" = 'profile' and "preparation_request"."scope_id" = "preparation_request"."candidate_id" and "preparation_request"."candidate_id" is not null and "preparation_request"."round_id" is null)
		or ("preparation_request"."task" = 'questions' and "preparation_request"."scope_id" = "preparation_request"."round_id" and "preparation_request"."candidate_id" is not null and "preparation_request"."round_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "preparation_run" (
	"id" uuid PRIMARY KEY NOT NULL,
	"request_id" uuid NOT NULL,
	"started_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"queue_ms" integer NOT NULL,
	"retry" integer NOT NULL,
	"provider_ms" integer,
	"input_tokens" integer,
	"output_tokens" integer,
	"status" "preparation_state" DEFAULT 'generating' NOT NULL,
	"reason" text
);
--> statement-breakpoint
ALTER TABLE "preparation_proposal" ADD CONSTRAINT "preparation_proposal_request_id_preparation_request_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."preparation_request"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "preparation_receipt" ADD CONSTRAINT "preparation_receipt_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "preparation_receipt" ADD CONSTRAINT "preparation_receipt_request_id_preparation_request_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."preparation_request"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "preparation_request" ADD CONSTRAINT "preparation_request_drive_id_drive_id_fk" FOREIGN KEY ("drive_id") REFERENCES "public"."drive"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "preparation_request" ADD CONSTRAINT "preparation_request_requester_id_user_id_fk" FOREIGN KEY ("requester_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "preparation_request" ADD CONSTRAINT "preparation_request_drive_id_candidate_id_drive_candidate_drive_id_id_fk" FOREIGN KEY ("drive_id","candidate_id") REFERENCES "public"."drive_candidate"("drive_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "preparation_request" ADD CONSTRAINT "preparation_request_drive_id_candidate_id_round_id_interview_round_drive_id_candidate_id_id_fk" FOREIGN KEY ("drive_id","candidate_id","round_id") REFERENCES "public"."interview_round"("drive_id","candidate_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "preparation_run" ADD CONSTRAINT "preparation_run_request_id_preparation_request_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."preparation_request"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "preparation_proposal_expiry" ON "preparation_proposal" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "preparation_receipt_expiry" ON "preparation_receipt" USING btree ("accepted_at");--> statement-breakpoint
CREATE INDEX "preparation_receipt_actor_time" ON "preparation_receipt" USING btree ("actor_id","accepted_at");--> statement-breakpoint
CREATE INDEX "preparation_receipt_request" ON "preparation_receipt" USING btree ("request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_one_pending" ON "preparation_request" USING btree ("task","scope_id") WHERE "preparation_request"."status" in ('queued', 'generating');--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_one_ready" ON "preparation_request" USING btree ("task","scope_id") WHERE "preparation_request"."status" = 'ready';--> statement-breakpoint
CREATE INDEX "preparation_scope" ON "preparation_request" USING btree ("task","scope_id","created_at","id");--> statement-breakpoint
CREATE INDEX "preparation_drive" ON "preparation_request" USING btree ("drive_id","task","status");--> statement-breakpoint
CREATE INDEX "preparation_requester" ON "preparation_request" USING btree ("requester_id","status");--> statement-breakpoint
CREATE INDEX "preparation_round" ON "preparation_request" USING btree ("round_id","status") WHERE "preparation_request"."round_id" is not null;--> statement-breakpoint
CREATE INDEX "preparation_finished" ON "preparation_request" USING btree ("finished_at") WHERE "preparation_request"."finished_at" is not null;--> statement-breakpoint
CREATE INDEX "preparation_pending" ON "preparation_request" USING btree ("task","created_at") WHERE "preparation_request"."status" in ('queued', 'generating');--> statement-breakpoint
CREATE INDEX "preparation_run_expiry" ON "preparation_run" USING btree ("started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_run_attempt" ON "preparation_run" USING btree ("request_id","retry");