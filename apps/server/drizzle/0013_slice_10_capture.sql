CREATE TABLE "capture_consent" (
	"epoch_id" uuid NOT NULL,
	"role" text NOT NULL,
	"session_digest" text NOT NULL,
	"disclosure" integer NOT NULL,
	"agreed_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "capture_consent_epoch_id_role_pk" PRIMARY KEY("epoch_id","role")
);
--> statement-breakpoint
CREATE TABLE "capture_epoch" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"round_id" uuid NOT NULL,
	"mode" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp (3) with time zone,
	"stopped_at" timestamp (3) with time zone,
	"stop_reason" text,
	CONSTRAINT "capture_epoch_scope" UNIQUE("round_id","id"),
	CONSTRAINT "capture_epoch_stop" CHECK (("capture_epoch"."stopped_at" is null) = ("capture_epoch"."stop_reason" is null))
);
--> statement-breakpoint
CREATE TABLE "capture_segment" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"round_id" uuid NOT NULL,
	"epoch_id" uuid NOT NULL,
	"source" text NOT NULL,
	"item" text NOT NULL,
	"start_ms" integer NOT NULL,
	"end_ms" integer NOT NULL,
	"text" text NOT NULL,
	"uncertain" boolean NOT NULL,
	"gap" boolean DEFAULT false NOT NULL,
	CONSTRAINT "capture_final_item" UNIQUE("epoch_id","source","item")
);
--> statement-breakpoint
CREATE TABLE "interview_capture_content" (
	"round_id" uuid PRIMARY KEY NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"selection_revision" integer DEFAULT 0 NOT NULL,
	"audio_ms" integer DEFAULT 0 NOT NULL,
	"transcript_bytes" integer DEFAULT 0 NOT NULL,
	"segments" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"closed_at" timestamp (3) with time zone
);
--> statement-breakpoint
ALTER TABLE "capture_consent" ADD CONSTRAINT "capture_consent_epoch_id_capture_epoch_id_fk" FOREIGN KEY ("epoch_id") REFERENCES "public"."capture_epoch"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capture_epoch" ADD CONSTRAINT "capture_epoch_round_id_interview_round_id_fk" FOREIGN KEY ("round_id") REFERENCES "public"."interview_round"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capture_segment" ADD CONSTRAINT "capture_segment_epoch_fk" FOREIGN KEY ("round_id","epoch_id") REFERENCES "public"."capture_epoch"("round_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "interview_capture_content" ADD CONSTRAINT "interview_capture_content_round_id_interview_round_id_fk" FOREIGN KEY ("round_id") REFERENCES "public"."interview_round"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "capture_one_live_epoch" ON "capture_epoch" USING btree ("round_id") WHERE "capture_epoch"."stopped_at" is null;--> statement-breakpoint
CREATE INDEX "capture_epoch_round" ON "capture_epoch" USING btree ("round_id","created_at");--> statement-breakpoint
CREATE INDEX "capture_segment_timeline" ON "capture_segment" USING btree ("round_id","start_ms","id");--> statement-breakpoint
CREATE INDEX "capture_content_expiry" ON "interview_capture_content" USING btree ("expires_at") WHERE "interview_capture_content"."closed_at" is null;