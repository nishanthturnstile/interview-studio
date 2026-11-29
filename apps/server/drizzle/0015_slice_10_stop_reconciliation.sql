ALTER TABLE "capture_epoch" ADD COLUMN "duration_ms" integer;
--> statement-breakpoint
UPDATE "capture_epoch" SET "duration_ms" = 0 WHERE "stopped_at" IS NOT NULL;
