import type { PreparationTask, Round, Skill } from "@studio/contracts";
import { hash } from "../interviews/store.ts";

type Excerpt = { ref: string; text: string };

export type PromptData =
	| { task: "profile"; resume: Excerpt[] }
	| { task: "skills"; job: Excerpt[] }
	| {
			task: "questions";
			resume: Excerpt[];
			job: Excerpt[];
			level: Round;
			skills: { ref: string; name: string }[];
	  };

export function boundedText(value: string, maxBytes: number) {
	const normalized = value
		.toWellFormed()
		.normalize("NFC")
		.replace(/\r\n?/g, "\n")
		.replace(/[^\S\n]+/gu, " ")
		.replace(/[\p{Cc}\p{Cf}]/gu, (char) => (char === "\n" ? char : ""))
		.trim();
	const bytes = Buffer.from(normalized);
	const limited = bytes.length > maxBytes;
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let end = maxBytes;
	while (limited && (bytes[end] & 0xc0) === 0x80) end--;
	const text = limited
		? decoder.decode(bytes.subarray(0, end)).trimEnd()
		: normalized;
	return { text, limited, digest: hash(normalized) };
}

export const escapePattern = (value: string) =>
	value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function omitContact(text: string, names: readonly string[]) {
	let value = text
		.replace(
			/^[ \t]*(?:full name|candidate name|name|address|email|e-mail|phone|mobile|contact|date of birth|dob|age|gender|marital status|nationality|linkedin|github|portfolio)\s*:[^\n]*/gimu,
			"",
		)
		.replace(/https?:\/\/\S+|www\.\S+/giu, "")
		.replace(/[^\s<>()[\],;|]+/gu, (token) => {
			const at = token.indexOf("@");
			return at > 0 && token.indexOf(".", at + 1) > at + 1 ? "" : token;
		})
		.replace(/(?:\+?\d[ .()-]*){7,}\d?/gu, "");
	for (const name of names) {
		if (name.trim())
			value = value.replace(new RegExp(escapePattern(name.trim()), "giu"), "");
	}
	return value;
}

function excerpts(prefix: string, value: string) {
	const result: Excerpt[] = [];
	let lines: string[] = [];
	let length = 0;
	for (const line of value.split("\n")) {
		if (length + line.length > 700 && length) {
			result.push({
				ref: `${prefix}${result.length + 1}`,
				text: lines.join("\n"),
			});
			lines = [];
			length = 0;
		}
		lines.push(line);
		length += line.length + 1;
	}
	if (length)
		result.push({
			ref: `${prefix}${result.length + 1}`,
			text: lines.join("\n"),
		});
	return result.filter((excerpt) => excerpt.text.trim());
}

export const profilePrompt = (resume: string): PromptData => ({
	task: "profile",
	resume: excerpts("r", resume),
});
export const skillsPrompt = (job: string): PromptData => ({
	task: "skills",
	job: excerpts("j", job),
});
export const questionsPrompt = (
	resume: string,
	job: string,
	level: Round,
	skills: Skill[],
): PromptData => ({
	task: "questions",
	resume: excerpts("r", resume),
	job: excerpts("j", job),
	level,
	skills: skills.map(({ name }, index) => ({
		ref: `s${index + 1}`,
		name: boundedText(name, 480).text,
	})),
});

export const syntheticResume =
	"Candidate Name: Taylor Example\nEmail: taylor@example.invalid\nTotal professional experience: 5 years\nDesigned synthetic inventory reconciliation for a fictional warehouse.";
export const syntheticJob =
	"Synthetic role: backend engineer for a fictional warehouse.\nL1: SQL fundamentals, HTTP APIs and data validation.\nL2: Design distributed inventory systems, resolve production incidents and coach teammates.";
export const syntheticSkills = [
	{ id: "1e187e5e-3bea-4fb9-9080-d61844e885cd", name: "SQL fundamentals" },
];
const fixtureResume = boundedText(syntheticResume, 24 * 1024);
const fixtureJob = boundedText(syntheticJob, 24 * 1024);
const fixtureQuestionResume = boundedText(
	omitContact(syntheticResume, ["Taylor Example"]),
	12 * 1024,
);
export const syntheticPrompts = {
	profile: profilePrompt(fixtureResume.text),
	skills: skillsPrompt(fixtureJob.text),
	questions: questionsPrompt(
		fixtureQuestionResume.text,
		fixtureJob.text,
		"l1",
		syntheticSkills,
	),
};
const syntheticL2Questions = questionsPrompt(
	fixtureQuestionResume.text,
	fixtureJob.text,
	"l2",
	[
		{
			id: "e3a7c763-5d68-4eec-a1a1-319926cd16bf",
			name: "Production incident response",
		},
	],
);
export const syntheticSourceDigests = {
	profile: [fixtureResume.digest],
	skills: [fixtureJob.digest],
	questions: [fixtureResume.digest, fixtureJob.digest],
} satisfies Record<PreparationTask, string[]>;

export function isSynthetic(data: PromptData, sourceDigests: string[]) {
	return (
		JSON.stringify(sourceDigests) ===
			JSON.stringify(syntheticSourceDigests[data.task]) &&
		(JSON.stringify(data) === JSON.stringify(syntheticPrompts[data.task]) ||
			(data.task === "questions" &&
				JSON.stringify(data) === JSON.stringify(syntheticL2Questions)))
	);
}
