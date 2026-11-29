import { z } from "zod";
import { assessmentDraftSchema } from "./assessments.ts";
import {
	candidateFieldsSchema,
	revisionSchema,
	selectionLimit,
	skillSchema,
} from "./drives.ts";

const id = z.uuid().transform((value) => value.toLowerCase());
const mode = z.enum(["generate", "regenerate"]);
export const preparationTaskSchema = z.enum(["profile", "skills", "questions"]);
export type PreparationTask = z.infer<typeof preparationTaskSchema>;
export const preparationCommandSchema = z.strictObject({ commandId: id, mode });
export type PreparationCommand = z.infer<typeof preparationCommandSchema>;
export const preparationBatchSchema = preparationCommandSchema.extend({
	candidateIds: z
		.array(id)
		.min(1)
		.max(selectionLimit)
		.refine((ids) => new Set(ids).size === ids.length),
});
export const preparationLookupSchema = z.strictObject({
	candidateIds: z.array(id).min(1).max(selectionLimit),
});
export const scheduledQuestionsSchema = z.strictObject({
	commandId: id,
	draftRevision: revisionSchema,
	questions: assessmentDraftSchema.shape.questions,
});
const skillProposal = skillSchema.extend({
	ref: z.string().regex(/^j[1-9][0-9]{0,4}$/),
});
const questionProposal = assessmentDraftSchema.shape.questions.element.extend({
	skillRef: z
		.string()
		.regex(/^s[1-9][0-9]?$/)
		.nullable(),
	evidenceRef: z
		.string()
		.regex(/^[jr][1-9][0-9]{0,4}$/)
		.nullable(),
});
export const preparationProposalSchema = z.discriminatedUnion("task", [
	z.object({
		task: z.literal("profile"),
		values: candidateFieldsSchema.extend({
			name: candidateFieldsSchema.shape.name.nullable(),
		}),
	}),
	z.object({
		task: z.literal("skills"),
		l1: z.array(skillProposal).max(8),
		l2: z.array(skillProposal).max(8),
	}),
	z.object({
		task: z.literal("questions"),
		questions: z.array(questionProposal).max(8),
	}),
]);
export type PreparationProposal = z.infer<typeof preparationProposalSchema>;
export const preparationStatusSchema = z.enum([
	"idle",
	"queued",
	"generating",
	"ready",
	"failed",
	"source_changed",
	"unavailable",
	"busy",
	"rate_limited",
	"retired",
]);
export type PreparationStatus = z.infer<typeof preparationStatusSchema>;
export const preparationFailureSchema = z.enum([
	"source_missing",
	"criteria_missing",
	"disabled",
	"synthetic_only",
	"round_closed",
	"interrupted",
	"timeout",
	"temporary",
	"quota",
	"authentication",
	"refusal",
	"invalid_output",
]);
export type PreparationFailure = z.infer<typeof preparationFailureSchema>;
export const preparationViewSchema = z.object({
	status: preparationStatusSchema,
	canGenerate: z.boolean(),
	limited: z.boolean(),
	reason: preparationFailureSchema.optional(),
	proposal: preparationProposalSchema.optional(),
});
export const preparationBatchViewSchema = z.array(
	z.object({
		candidateId: id,
		status: preparationStatusSchema,
		reason: preparationFailureSchema.optional(),
		canGenerate: z.boolean(),
	}),
);
export type PreparationView = z.infer<typeof preparationViewSchema>;
