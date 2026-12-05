import { randomUUID } from "node:crypto";
import {
	type PreparationProposal,
	preparationProposalSchema,
} from "@studio/contracts";
import { z } from "zod";
import { explicitResumeYears } from "../drives/resume-suggestions.ts";
import { escapePattern, type PromptData } from "./input.ts";

const nullableField = <T extends z.ZodType>(value: T) =>
	z.strictObject({ value: value.nullable(), ref: z.string().nullable() });
export const outputSchemas = {
	profile: z.strictObject({
		name: nullableField(z.string()),
		email: nullableField(z.string()),
		years: nullableField(z.number()),
	}),
	skills: z.strictObject({
		l1: z.array(z.strictObject({ name: z.string(), ref: z.string() })),
		l2: z.array(z.strictObject({ name: z.string(), ref: z.string() })),
	}),
	questions: z.strictObject({
		questions: z.array(
			z.strictObject({
				text: z.string(),
				skillRef: z.string().nullable(),
				evidenceRef: z.string().nullable(),
			}),
		),
	}),
};

export const localQuestionsOutputSchema = outputSchemas.questions.extend({
	questions: outputSchemas.questions.shape.questions.element
		.extend({ text: z.string().regex(/^[^\r\n@]*\?$/) })
		.array(),
});

function clean(value: string, max: number) {
	if (
		!value.isWellFormed() ||
		/[\p{Cc}\p{Cf}]/u.test(value) ||
		Array.from(value).length > max
	)
		throw new Error("Invalid generated text");
	const text = value.normalize("NFC").trim().replace(/\s+/gu, " ");
	if (!text) throw new Error("Empty generated text");
	return text;
}
const comparable = (value: string) =>
	value.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();

function hasValue(quote: string, value: string, email = false) {
	const part = escapePattern(comparable(value));
	const token = email ? "[\\w.!#$%&'*+/=?^_`{|}~@-]" : "[\\p{L}\\p{M}]";
	return new RegExp(`(?<!${token})${part}(?!${token})`, "u").test(
		comparable(quote),
	);
}

function cite<T>(
	field: { ref: string | null; value: T | null },
	excerpts: { ref: string; text: string }[],
	ground: (value: T, quote: string) => T | null,
) {
	if (field.value === null && field.ref === null) return null;
	const quote = excerpts.find(({ ref }) => ref === field.ref)?.text;
	if (field.value === null || !quote)
		throw new Error("Invalid generated citation");
	return ground(field.value, quote);
}

function unique<T>(values: T[], key: (value: T) => string) {
	const seen = new Set<string>();
	return values.filter((value) => {
		const name = comparable(key(value));
		if (seen.has(name)) return false;
		seen.add(name);
		return true;
	});
}

export function validateProposal(
	data: PromptData,
	output: unknown,
	explicitYears: number | null,
): PreparationProposal {
	switch (data.task) {
		case "profile": {
			const raw = outputSchemas.profile.parse(output);
			return preparationProposalSchema.parse({
				task: data.task,
				values: {
					name: cite(raw.name, data.resume, (value, quote) => {
						const text = clean(value, 120);
						if (!hasValue(quote, text)) throw new Error("Unsupported name");
						return text;
					}),
					email: cite(raw.email, data.resume, (value, quote) => {
						const text = clean(value, 254);
						if (!hasValue(quote, text, true))
							throw new Error("Unsupported email");
						return text;
					}),
					years: cite(raw.years, data.resume, (value, quote) => {
						if (
							value < 0 ||
							value > 80 ||
							explicitYears === null ||
							explicitYears !== value
						)
							return null;
						return explicitResumeYears(quote) === value ? value : null;
					}),
				},
			});
		}
		case "skills": {
			const raw = outputSchemas.skills.parse(output);
			const names = (rows: typeof raw.l1) => {
				if (rows.length > 8) throw new Error("Too many generated skills");
				return unique(
					rows.map(({ name, ref }) => {
						if (!data.job.some((excerpt) => excerpt.ref === ref))
							throw new Error("Invalid skill citation");
						return { id: randomUUID(), name: clean(name, 120), ref };
					}),
					({ name }) => name,
				);
			};
			return preparationProposalSchema.parse({
				task: data.task,
				l1: names(raw.l1),
				l2: names(raw.l2),
			});
		}
		case "questions": {
			const { questions } = outputSchemas.questions.parse(output);
			if (questions.length > 8) throw new Error("Too many generated questions");
			const evidence = new Set(
				[...data.resume, ...data.job].map(({ ref }) => ref),
			);
			const skills = new Set(data.skills.map(({ ref }) => ref));
			return preparationProposalSchema.parse({
				task: data.task,
				questions: unique(
					questions.map(({ text, skillRef, evidenceRef }) => {
						if (
							(skillRef !== null && !skills.has(skillRef)) ||
							(evidenceRef !== null && !evidence.has(evidenceRef))
						)
							throw new Error("Invalid question citation");
						const question = clean(text, 500);
						if (!question.endsWith("?") || /@|https?:\/\//iu.test(question))
							throw new Error("Invalid generated question");
						return { id: randomUUID(), text: question, skillRef, evidenceRef };
					}),
					({ text }) => text,
				),
			});
		}
	}
}
