CREATE TABLE "interview_approved_evidence" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"round_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"content" jsonb NOT NULL,
	"artifact_kind" "interview_artifact_kind",
	"artifact_id" uuid,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "interview_asked_question" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"round_id" uuid NOT NULL,
	"question_id" uuid,
	"text" text NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"skill_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"segment_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"asked_ms" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "interview_assistance_proposal" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"request_id" uuid NOT NULL,
	"value" jsonb NOT NULL,
	"state" text DEFAULT 'untouched' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "interview_assistance_request" (
	"id" uuid PRIMARY KEY NOT NULL,
	"round_id" uuid NOT NULL,
	"requester" text NOT NULL,
	"session_id" text,
	"task" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"generation" integer NOT NULL,
	"skill_revision" integer NOT NULL,
	"asked_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"segment_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"evidence_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"fingerprint" text NOT NULL,
	"model" text NOT NULL,
	"prompt_revision" integer NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"deadline" timestamp (3) with time zone NOT NULL,
	"finished_at" timestamp (3) with time zone,
	"claim" uuid,
	"failure" text,
	"run_ms" integer,
	"input_tokens" integer,
	"output_tokens" integer
);
--> statement-breakpoint
CREATE TABLE "interview_staged_evidence" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"round_id" uuid NOT NULL,
	"content" jsonb NOT NULL,
	"artifact_kind" "interview_artifact_kind",
	"artifact_id" uuid,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "interview_assessment_version" ADD COLUMN "content_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "interview_assessment_version" ADD COLUMN "content_expired_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "capture_segment" ADD COLUMN "speaker" text;--> statement-breakpoint
ALTER TABLE "interview_approved_evidence" ADD CONSTRAINT "approved_evidence_version_fk" FOREIGN KEY ("round_id","version_id") REFERENCES "public"."interview_assessment_version"("round_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "interview_approved_evidence" ADD CONSTRAINT "approved_exact_artifact_fk" FOREIGN KEY ("round_id","artifact_kind","artifact_id") REFERENCES "public"."interview_artifact_revision"("round_id","kind","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "interview_asked_question" ADD CONSTRAINT "interview_asked_question_round_id_interview_round_id_fk" FOREIGN KEY ("round_id") REFERENCES "public"."interview_round"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "interview_assistance_proposal" ADD CONSTRAINT "interview_assistance_proposal_request_id_interview_assistance_request_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."interview_assistance_request"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "interview_assistance_request" ADD CONSTRAINT "interview_assistance_request_round_id_interview_round_id_fk" FOREIGN KEY ("round_id") REFERENCES "public"."interview_round"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "interview_staged_evidence" ADD CONSTRAINT "interview_staged_evidence_round_id_interview_round_id_fk" FOREIGN KEY ("round_id") REFERENCES "public"."interview_round"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "interview_staged_evidence" ADD CONSTRAINT "staged_exact_artifact_fk" FOREIGN KEY ("round_id","artifact_kind","artifact_id") REFERENCES "public"."interview_artifact_revision"("round_id","kind","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "approved_evidence_version" ON "interview_approved_evidence" USING btree ("round_id","version_id","created_at");--> statement-breakpoint
CREATE INDEX "approved_evidence_artifact" ON "interview_approved_evidence" USING btree ("round_id","artifact_kind","artifact_id") WHERE "interview_approved_evidence"."artifact_id" is not null;--> statement-breakpoint
CREATE INDEX "asked_question_timeline" ON "interview_asked_question" USING btree ("round_id","asked_ms","id");--> statement-breakpoint
CREATE INDEX "assistance_request_proposals" ON "interview_assistance_proposal" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "assistance_round" ON "interview_assistance_request" USING btree ("round_id","created_at");--> statement-breakpoint
CREATE INDEX "assistance_deadline" ON "interview_assistance_request" USING btree ("deadline") WHERE "interview_assistance_request"."finished_at" is null;--> statement-breakpoint
CREATE INDEX "assistance_retention" ON "interview_assistance_request" USING btree ("finished_at");--> statement-breakpoint
CREATE UNIQUE INDEX "assistance_one_pending_task" ON "interview_assistance_request" USING btree ("round_id","task") WHERE "interview_assistance_request"."finished_at" is null;--> statement-breakpoint
CREATE INDEX "staged_evidence_round" ON "interview_staged_evidence" USING btree ("round_id","created_at","id");