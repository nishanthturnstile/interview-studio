import { z } from "zod";
import { isWorkspaceText } from "./interview-text.ts";

export const captureLeaseMs = 6000;
export const captureHeartbeatMs = 2000;
export const captureDisclosure = 1;
export const captureFrameBytes = 964;
export const captureStopReasons = [
	"stopped",
	"disconnected",
	"expired",
	"permission",
	"device",
	"provider",
	"closed",
	"access",
	"capacity",
	"backlog",
	"limit",
	"restart",
] as const;
export type CaptureStopReason = (typeof captureStopReasons)[number];
export const captureSourceSchema = z.enum(["candidate", "panelist", "shared"]);
export type CaptureSource = z.infer<typeof captureSourceSchema>;
const featureAvailabilitySchema = z.enum([
	"disabled",
	"setup",
	"worker",
	"ready",
]);
export const captureAvailabilitySchema = z.object({
	enabled: z.boolean(),
	availability: featureAvailabilitySchema,
	fixture: z.boolean(),
});
export const captureStopSchema = z.strictObject({ epoch: z.uuid() });
export const captureControlSchema = z.discriminatedUnion("type", [
	z.strictObject({ type: z.literal("request") }),
	z.strictObject({
		type: z.literal("agree"),
		epoch: z.uuid(),
		disclosure: z.literal(captureDisclosure),
	}),
	z.strictObject({ type: z.literal("takeover") }),
	z.strictObject({
		type: z.literal("heartbeat"),
		epoch: z.uuid(),
		sequence: z.number().int().min(1).max(2_147_483_647),
	}),
	z.strictObject({ type: z.literal("ready"), epoch: z.uuid() }),
	z.strictObject({
		type: z.literal("stop"),
		epoch: z.uuid(),
		reason: z
			.enum(["stopped", "permission", "device", "backlog"])
			.default("stopped"),
	}),
]);
export const captureSegmentSchema = z.object({
	id: z.uuid(),
	source: captureSourceSchema,
	startMs: z.number().int().nonnegative(),
	endMs: z.number().int().nonnegative(),
	text: z.string().max(4096),
	uncertain: z.boolean(),
	gap: z.boolean(),
});
export type CaptureSegment = z.infer<typeof captureSegmentSchema>;

export const captureEventSchema = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("idle"),
		occupied: z.boolean(),
		shared: z.boolean(),
	}),
	z.object({
		type: z.literal("state"),
		epoch: z.uuid(),
		phase: z.enum(["consent", "connecting", "permission", "capturing"]),
		agreed: z.boolean(),
		otherAgreed: z.boolean(),
		microphone: z.boolean(),
	}),
	z.object({
		type: z.literal("lease"),
		epoch: z.uuid(),
		sequence: z.number().int().positive(),
	}),
	z.object({
		type: z.literal("stopped"),
		epoch: z.uuid().optional(),
		reason: z.enum(captureStopReasons),
	}),
	z.object({
		type: z.literal("partial"),
		source: captureSourceSchema,
		text: z.string().max(4096),
	}),
	z.object({ type: z.literal("segment"), segment: captureSegmentSchema }),
]);
export type CaptureEvent = z.infer<typeof captureEventSchema>;

const captureText = (max: number) =>
	z.string().trim().min(1).max(max).refine(isWorkspaceText);
const referenceIds = z
	.array(z.uuid())
	.max(20)
	.refine((ids) => new Set(ids).size === ids.length);
const artifactKind = z.enum(["code", "board"]);
export const askedQuestionSchema = z.object({
	id: z.uuid(),
	questionId: z.uuid().nullable(),
	text: captureText(500),
	notes: z.string().max(2000),
	skillIds: referenceIds,
	segmentIds: referenceIds,
	askedMs: z.number().int().nonnegative(),
});
export const evidenceContentSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("excerpt"),
		text: captureText(1200),
		segmentId: z.uuid(),
		speaker: captureSourceSchema.optional(),
	}),
	z.object({
		kind: z.literal("artifact"),
		artifactKind,
		revisionId: z.uuid(),
		label: captureText(200),
	}),
	z.object({ kind: z.literal("summary"), text: captureText(2000) }),
	z.object({ kind: z.literal("topic"), text: captureText(500) }),
]);
export type EvidenceContent = z.infer<typeof evidenceContentSchema>;
export const reviewedEvidenceSchema = z.object({
	id: z.uuid(),
	content: evidenceContentSchema,
});
export const evidenceSelectionSchema = z.strictObject({
	revision: z.number().int().nonnegative(),
	include: z.boolean(),
});
const edit = { commandId: z.uuid(), revision: z.number().int().nonnegative() };
export const evidenceCommandSchema = z.discriminatedUnion("action", [
	z.strictObject({
		...edit,
		action: z.literal("ask"),
		questionId: z.uuid().optional(),
		text: captureText(500),
		notes: captureText(2000).optional(),
		skillIds: referenceIds,
	}),
	z.strictObject({
		...edit,
		action: z.literal("link"),
		id: z.uuid(),
		segmentIds: referenceIds,
		notes: captureText(2000).or(z.literal("")).optional(),
	}),
	z.strictObject({
		...edit,
		action: z.literal("excerpt"),
		segmentId: z.uuid(),
		text: captureText(1200),
		speaker: captureSourceSchema.optional(),
	}),
	z.strictObject({
		...edit,
		action: z.literal("attribute"),
		segmentId: z.uuid(),
		speaker: captureSourceSchema.nullable(),
	}),
	z.strictObject({
		...edit,
		action: z.literal("artifact"),
		artifactKind,
		revisionId: z.uuid(),
		label: captureText(200),
	}),
	z.strictObject({
		...edit,
		action: z.literal("summary"),
		text: captureText(2000),
	}),
	z.strictObject({
		...edit,
		action: z.literal("topic"),
		text: captureText(500),
	}),
	z.strictObject({ ...edit, action: z.literal("remove"), id: z.uuid() }),
]);
export const evidenceViewSchema = z.object({
	revision: z.number().nonnegative(),
	expired: z.boolean(),
	transcript: z.array(captureSegmentSchema),
	next: z.uuid().nullable(),
	asked: z.array(askedQuestionSchema),
	selected: z.array(reviewedEvidenceSchema),
});
export type EvidenceView = z.infer<typeof evidenceViewSchema>;

export const assistanceTaskSchema = z.enum(["follow_up", "feedback"]);
export type AssistanceTask = z.infer<typeof assistanceTaskSchema>;
export const assistanceRequestSchema = z.strictObject({
	commandId: z.uuid(),
	task: assistanceTaskSchema,
	askedIds: referenceIds.max(8),
	segmentIds: referenceIds.max(12),
	evidenceIds: referenceIds.max(6),
});
export const assistanceReviewSchema = z.strictObject({
	commandId: z.uuid(),
	proposalId: z.uuid(),
	action: z.enum(["apply", "dismiss"]),
});
export const assistanceDraftSchema = z.strictObject({
	kind: z.enum(["question", "feedback", "summary", "topic", "missing"]),
	text: captureText(500),
	skillId: z.uuid().nullable(),
	askedId: z.uuid().nullable(),
	sources: referenceIds.max(8),
});
export type AssistanceDraft = z.infer<typeof assistanceDraftSchema>;
export const assistanceOutputSchema = z.strictObject({
	drafts: z.array(assistanceDraftSchema).max(8),
});
export const assistanceProposalSchema = assistanceDraftSchema.extend({
	id: z.uuid(),
	state: z.enum(["untouched", "applied", "dismissed"]),
});
export const assistanceStatusSchema = z.enum([
	"queued",
	"running",
	"ready",
	"failed",
	"stale",
]);
export const assistanceViewSchema = z.object({
	enabled: z.boolean(),
	availability: featureAvailabilitySchema,
	fixture: z.boolean(),
	canFollowUp: z.boolean(),
	requests: z.array(
		z.object({
			id: z.uuid(),
			task: assistanceTaskSchema,
			status: assistanceStatusSchema,
			failure: z.string().nullable(),
			proposals: z.array(assistanceProposalSchema),
		}),
	),
});
