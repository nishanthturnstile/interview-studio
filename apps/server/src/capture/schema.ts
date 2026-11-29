import type {
	AssistanceDraft,
	AssistanceTask,
	assistanceStatusSchema,
	CaptureSource,
	CaptureStopReason,
	EvidenceContent,
} from "@studio/contracts";
import { sql } from "drizzle-orm";
import {
	boolean,
	check,
	foreignKey,
	index,
	integer,
	jsonb,
	pgTable,
	primaryKey,
	text,
	timestamp,
	unique,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";
import type { z } from "zod";
import {
	interviewArtifactKind,
	interviewArtifactRevision,
	interviewAssessmentVersion,
	interviewRound,
} from "../interviews/schema.ts";

const time = (name: string) =>
	timestamp(name, { withTimezone: true, precision: 3 });
export const captureEpoch = pgTable(
	"capture_epoch",
	{
		id: uuid().primaryKey().defaultRandom(),
		roundId: uuid("round_id")
			.notNull()
			.references(() => interviewRound.id),
		mode: text({ enum: ["virtual", "in_person"] }).notNull(),
		createdAt: time("created_at").notNull().defaultNow(),
		startedAt: time("started_at"),
		stoppedAt: time("stopped_at"),
		stopReason: text("stop_reason").$type<CaptureStopReason>(),
		durationMs: integer("duration_ms"),
	},
	(t) => [
		unique("capture_epoch_scope").on(t.roundId, t.id),
		uniqueIndex("capture_one_live_epoch")
			.on(t.roundId)
			.where(sql`${t.stoppedAt} is null`),
		index("capture_epoch_round").on(t.roundId, t.createdAt),
		check(
			"capture_epoch_stop",
			sql`(${t.stoppedAt} is null) = (${t.stopReason} is null)`,
		),
	],
);
export const captureConsent = pgTable(
	"capture_consent",
	{
		epochId: uuid("epoch_id")
			.notNull()
			.references(() => captureEpoch.id, { onDelete: "cascade" }),
		role: text({ enum: ["candidate", "panelist"] }).notNull(),
		sessionDigest: text("session_digest").notNull(),
		disclosure: integer().notNull(),
		agreedAt: time("agreed_at").notNull().defaultNow(),
	},
	(t) => [primaryKey({ columns: [t.epochId, t.role] })],
);

export const interviewCaptureContent = pgTable(
	"interview_capture_content",
	{
		roundId: uuid("round_id")
			.primaryKey()
			.references(() => interviewRound.id),
		generation: integer().notNull().default(1),
		revision: integer().notNull().default(0),
		selectionRevision: integer("selection_revision").notNull().default(0),
		audioMs: integer("audio_ms").notNull().default(0),
		transcriptBytes: integer("transcript_bytes").notNull().default(0),
		segments: integer().notNull().default(0),
		expiresAt: time("expires_at").notNull(),
		closedAt: time("closed_at"),
	},
	(t) => [
		index("capture_content_expiry")
			.on(t.expiresAt)
			.where(sql`${t.closedAt} is null`),
	],
);

export const captureSegment = pgTable(
	"capture_segment",
	{
		id: uuid().primaryKey().defaultRandom(),
		roundId: uuid("round_id").notNull(),
		epochId: uuid("epoch_id").notNull(),
		source: text().$type<CaptureSource>().notNull(),
		speaker: text().$type<CaptureSource>(),
		item: text().notNull(),
		startMs: integer("start_ms").notNull(),
		endMs: integer("end_ms").notNull(),
		text: text().notNull(),
		uncertain: boolean().notNull(),
		gap: boolean().notNull().default(false),
	},
	(t) => [
		foreignKey({
			columns: [t.roundId, t.epochId],
			foreignColumns: [captureEpoch.roundId, captureEpoch.id],
			name: "capture_segment_epoch_fk",
		}),
		unique("capture_final_item").on(t.epochId, t.source, t.item),
		index("capture_segment_timeline").on(t.roundId, t.startMs, t.id),
	],
);

export const askedQuestion = pgTable(
	"interview_asked_question",
	{
		id: uuid().primaryKey().defaultRandom(),
		roundId: uuid("round_id")
			.notNull()
			.references(() => interviewRound.id),
		questionId: uuid("question_id"),
		text: text().notNull(),
		notes: text().notNull().default(""),
		skillIds: jsonb("skill_ids").$type<string[]>().notNull().default([]),
		segmentIds: jsonb("segment_ids").$type<string[]>().notNull().default([]),
		askedMs: integer("asked_ms").notNull(),
	},
	(t) => [index("asked_question_timeline").on(t.roundId, t.askedMs, t.id)],
);

export const stagedEvidence = pgTable(
	"interview_staged_evidence",
	{
		id: uuid().primaryKey().defaultRandom(),
		roundId: uuid("round_id")
			.notNull()
			.references(() => interviewRound.id),
		content: jsonb().$type<EvidenceContent>().notNull(),
		artifactKind: interviewArtifactKind("artifact_kind"),
		artifactId: uuid("artifact_id"),
		createdAt: time("created_at").notNull().defaultNow(),
	},
	(t) => [
		index("staged_evidence_round").on(t.roundId, t.createdAt, t.id),
		foreignKey({
			columns: [t.roundId, t.artifactKind, t.artifactId],
			foreignColumns: [
				interviewArtifactRevision.roundId,
				interviewArtifactRevision.kind,
				interviewArtifactRevision.id,
			],
			name: "staged_exact_artifact_fk",
		}),
	],
);

export const approvedEvidence = pgTable(
	"interview_approved_evidence",
	{
		id: uuid().primaryKey().defaultRandom(),
		roundId: uuid("round_id").notNull(),
		versionId: uuid("version_id").notNull(),
		content: jsonb().$type<EvidenceContent>().notNull(),
		artifactKind: interviewArtifactKind("artifact_kind"),
		artifactId: uuid("artifact_id"),
		createdAt: time("created_at").notNull().defaultNow(),
	},
	(t) => [
		index("approved_evidence_version").on(t.roundId, t.versionId, t.createdAt),
		index("approved_evidence_artifact")
			.on(t.roundId, t.artifactKind, t.artifactId)
			.where(sql`${t.artifactId} is not null`),
		foreignKey({
			columns: [t.roundId, t.versionId],
			foreignColumns: [
				interviewAssessmentVersion.roundId,
				interviewAssessmentVersion.id,
			],
			name: "approved_evidence_version_fk",
		}),
		foreignKey({
			columns: [t.roundId, t.artifactKind, t.artifactId],
			foreignColumns: [
				interviewArtifactRevision.roundId,
				interviewArtifactRevision.kind,
				interviewArtifactRevision.id,
			],
			name: "approved_exact_artifact_fk",
		}),
	],
);

export const interviewAssistanceRequest = pgTable(
	"interview_assistance_request",
	{
		id: uuid().primaryKey(),
		roundId: uuid("round_id")
			.notNull()
			.references(() => interviewRound.id),
		requester: text().notNull(),
		sessionId: text("session_id"),
		task: text().$type<AssistanceTask>().notNull(),
		status: text()
			.$type<z.infer<typeof assistanceStatusSchema>>()
			.notNull()
			.default("queued"),
		generation: integer().notNull(),
		skillRevision: integer("skill_revision").notNull(),
		askedIds: jsonb("asked_ids").$type<string[]>().notNull().default([]),
		segmentIds: jsonb("segment_ids").$type<string[]>().notNull().default([]),
		evidenceIds: jsonb("evidence_ids").$type<string[]>().notNull().default([]),
		fingerprint: text().notNull(),
		model: text().notNull(),
		promptRevision: integer("prompt_revision").notNull(),
		createdAt: time("created_at").notNull().defaultNow(),
		deadline: time("deadline").notNull(),
		finishedAt: time("finished_at"),
		claim: uuid(),
		failure: text(),
		runMs: integer("run_ms"),
		inputTokens: integer("input_tokens"),
		outputTokens: integer("output_tokens"),
	},
	(t) => [
		index("assistance_round").on(t.roundId, t.createdAt),
		index("assistance_deadline")
			.on(t.deadline)
			.where(sql`${t.finishedAt} is null`),
		index("assistance_retention").on(t.finishedAt),
		uniqueIndex("assistance_one_pending_task")
			.on(t.roundId, t.task)
			.where(sql`${t.finishedAt} is null`),
	],
);

export const interviewAssistanceProposal = pgTable(
	"interview_assistance_proposal",
	{
		id: uuid().defaultRandom().primaryKey(),
		requestId: uuid("request_id")
			.notNull()
			.references(() => interviewAssistanceRequest.id, { onDelete: "cascade" }),
		value: jsonb().$type<AssistanceDraft>().notNull(),
		state: text({ enum: ["untouched", "applied", "dismissed"] })
			.notNull()
			.default("untouched"),
	},
	(t) => [index("assistance_request_proposals").on(t.requestId)],
);
