import type {
	PreparationFailure,
	PreparationProposal,
} from "@studio/contracts";
import { sql } from "drizzle-orm";
import {
	boolean,
	check,
	foreignKey,
	index,
	integer,
	jsonb,
	pgEnum,
	pgTable,
	primaryKey,
	text,
	timestamp,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";
import { drive, driveCandidate } from "../drives/schema.ts";
import { interviewRound } from "../interviews/schema.ts";
import { user } from "../staff/auth-schema.ts";

export const preparationTask = pgEnum("preparation_task", [
	"profile",
	"skills",
	"questions",
]);
export const preparationState = pgEnum("preparation_state", [
	"queued",
	"generating",
	"ready",
	"failed",
	"source_changed",
	"unavailable",
	"retired",
]);
const when = (name: string) =>
	timestamp(name, { withTimezone: true, precision: 3 });

export const preparationRequest = pgTable(
	"preparation_request",
	{
		id: uuid().primaryKey().defaultRandom(),
		correlationId: uuid("correlation_id").notNull().defaultRandom(),
		task: preparationTask().notNull(),
		scopeId: uuid("scope_id").notNull(),
		driveId: uuid("drive_id")
			.notNull()
			.references(() => drive.id),
		candidateId: uuid("candidate_id"),
		roundId: uuid("round_id"),
		requesterId: text("requester_id")
			.notNull()
			.references(() => user.id),
		fingerprint: text().notNull(),
		sourceVersions: jsonb("source_versions").$type<SourceVersions>().notNull(),
		model: text().notNull(),
		promptVersion: integer("prompt_version").notNull(),
		schemaVersion: integer("schema_version").notNull(),
		limited: boolean().notNull(),
		status: preparationState().notNull().default("queued"),
		reason: text().$type<PreparationFailure>(),
		claim: uuid(),
		createdAt: when("created_at").notNull().defaultNow(),
		finishedAt: when("finished_at"),
	},
	(t) => [
		foreignKey({
			columns: [t.driveId, t.candidateId],
			foreignColumns: [driveCandidate.driveId, driveCandidate.id],
		}),
		foreignKey({
			columns: [t.driveId, t.candidateId, t.roundId],
			foreignColumns: [
				interviewRound.driveId,
				interviewRound.candidateId,
				interviewRound.id,
			],
		}),
		check(
			"preparation_request_typed_scope",
			sql`
		(${t.task} = 'skills' and ${t.scopeId} = ${t.driveId} and ${t.candidateId} is null and ${t.roundId} is null)
		or (${t.task} = 'profile' and ${t.scopeId} = ${t.candidateId} and ${t.candidateId} is not null and ${t.roundId} is null)
		or (${t.task} = 'questions' and ${t.scopeId} = ${t.roundId} and ${t.candidateId} is not null and ${t.roundId} is not null)`,
		),
		uniqueIndex("preparation_one_pending")
			.on(t.task, t.scopeId)
			.where(sql`${t.status} in ('queued', 'generating')`),
		uniqueIndex("preparation_one_ready")
			.on(t.task, t.scopeId)
			.where(sql`${t.status} = 'ready'`),
		index("preparation_scope").on(t.task, t.scopeId, t.createdAt, t.id),
		index("preparation_drive").on(t.driveId, t.task, t.status),
		index("preparation_requester").on(t.requesterId, t.status),
		index("preparation_round")
			.on(t.roundId, t.status)
			.where(sql`${t.roundId} is not null`),
		index("preparation_finished")
			.on(t.finishedAt)
			.where(sql`${t.finishedAt} is not null`),
		index("preparation_pending")
			.on(t.task, t.createdAt)
			.where(sql`${t.status} in ('queued', 'generating')`),
	],
);

export type SourceVersions = {
	resume?: { id: string; generation: number; digest: string };
	job?: {
		revision: number;
		id: string | null;
		generation: number | null;
		digest: string;
	};
	assignment?: {
		roundId: string;
		level: "l1" | "l2";
		panelistId: string;
		criteria: string;
	};
};

export const preparationReceipt = pgTable(
	"preparation_receipt",
	{
		actorId: text("actor_id")
			.notNull()
			.references(() => user.id),
		task: preparationTask().notNull(),
		scopeId: uuid("scope_id").notNull(),
		commandId: uuid("command_id").notNull(),
		intent: text().notNull(),
		requestId: uuid("request_id")
			.notNull()
			.references(() => preparationRequest.id),
		acceptedAt: when("accepted_at").notNull().defaultNow(),
	},
	(t) => [
		primaryKey({ columns: [t.actorId, t.task, t.scopeId, t.commandId] }),
		index("preparation_receipt_expiry").on(t.acceptedAt),
		index("preparation_receipt_actor_time").on(t.actorId, t.acceptedAt),
		index("preparation_receipt_request").on(t.requestId),
	],
);

export const preparationProposal = pgTable(
	"preparation_proposal",
	{
		requestId: uuid("request_id")
			.primaryKey()
			.references(() => preparationRequest.id, { onDelete: "cascade" }),
		content: jsonb().$type<PreparationProposal>().notNull(),
		createdAt: when("created_at").notNull().defaultNow(),
	},
	(t) => [index("preparation_proposal_expiry").on(t.createdAt)],
);

export const preparationRun = pgTable(
	"preparation_run",
	{
		id: uuid().primaryKey(),
		requestId: uuid("request_id")
			.notNull()
			.references(() => preparationRequest.id, { onDelete: "cascade" }),
		startedAt: when("started_at").notNull().defaultNow(),
		queueMs: integer("queue_ms").notNull(),
		retry: integer().notNull(),
		providerMs: integer("provider_ms"),
		inputTokens: integer("input_tokens"),
		outputTokens: integer("output_tokens"),
		status: preparationState().notNull().default("generating"),
		reason: text().$type<PreparationFailure>(),
	},
	(t) => [
		index("preparation_run_expiry").on(t.startedAt),
		uniqueIndex("preparation_run_attempt").on(t.requestId, t.retry),
	],
);
