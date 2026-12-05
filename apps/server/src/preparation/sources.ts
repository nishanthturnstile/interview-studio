import type { PreparationFailure, PreparationTask } from "@studio/contracts";
import { and, eq } from "drizzle-orm";
import { explicitResumeYears } from "../drives/resume-suggestions.ts";
import { drive, driveDocument } from "../drives/schema.ts";
import { currentPassingL1 } from "../interviews/assessments.ts";
import { InterviewProblem } from "../interviews/problem.ts";
import { interviewAssessment, interviewRound } from "../interviews/schema.ts";
import {
	hash,
	lockCandidacy,
	lockStaff,
	type Transaction,
} from "../interviews/store.ts";
import { requireNoPendingReview } from "../interviews/workflow.ts";
import {
	type PreparationConfig,
	promptVersion,
	schemaVersion,
} from "./config.ts";
import {
	boundedText,
	isSynthetic,
	omitContact,
	type PromptData,
	profilePrompt,
	questionsPrompt,
	skillsPrompt,
} from "./input.ts";
import type { SourceVersions } from "./schema.ts";

export type PreparationScope =
	| { task: "profile"; driveId: string; candidateId: string }
	| { task: "skills"; driveId: string }
	| { task: "questions"; roundId: string };
export const scopeId = (scope: PreparationScope) =>
	scope.task === "questions"
		? scope.roundId
		: scope.task === "profile"
			? scope.candidateId
			: scope.driveId;

export type Source = {
	data: PromptData;
	versions: SourceVersions;
	sourceDigests: string[];
	fingerprint: string;
	limited: boolean;
	explicitYears: number | null;
};
type ScopeFacts = {
	task: PreparationTask;
	driveId: string;
	candidateId: string | null;
	roundId: string | null;
};
export type ResolvedPreparation = ScopeFacts & {
	source?: Source;
	reason?: PreparationFailure;
};

async function getDocument(
	tx: Transaction,
	driveId: string,
	id: string,
	kind: "resume" | "job_description",
) {
	const [row] = await tx
		.select({
			id: driveDocument.id,
			generation: driveDocument.generation,
			parseState: driveDocument.parseState,
			text: driveDocument.extractedText,
			suggestions: driveDocument.suggestions,
		})
		.from(driveDocument)
		.where(
			and(
				eq(driveDocument.driveId, driveId),
				eq(driveDocument.id, id),
				eq(driveDocument.kind, kind),
				eq(driveDocument.uploadState, "stored"),
			),
		)
		.for("share");
	return row;
}

async function jobSource(tx: Transaction, driveId: string, limit: number) {
	const [row] = await tx
		.select({
			id: drive.activeJdId,
			text: drive.jdText,
			revision: drive.jdRevision,
		})
		.from(drive)
		.where(eq(drive.id, driveId))
		.for("share");
	if (!row) throw new InterviewProblem(404, "not_found");
	const fallback =
		row.text === null && row.id
			? await getDocument(tx, driveId, row.id, "job_description")
			: null;
	const text =
		row.text ?? (fallback?.parseState === "succeeded" ? fallback.text : null);
	if (text === null) return null;
	const input = boundedText(text, limit);
	return {
		input,
		version: {
			revision: row.revision,
			id: fallback?.id ?? null,
			generation: fallback?.generation ?? null,
			digest: input.digest,
		},
	};
}

export async function resolvePreparation(
	tx: Transaction,
	scope: PreparationScope,
	actorId: string,
	domains: ReadonlySet<string>,
	config: PreparationConfig,
): Promise<ResolvedPreparation> {
	let round: typeof interviewRound.$inferSelect | undefined;
	if (scope.task === "questions") {
		[round] = await tx
			.select()
			.from(interviewRound)
			.where(
				and(
					eq(interviewRound.id, scope.roundId),
					eq(interviewRound.panelistId, actorId),
				),
			);
		if (!round) throw new InterviewProblem(404, "not_found");
	}
	const driveId = scope.task === "questions" ? round?.driveId : scope.driveId;
	if (!driveId) throw new InterviewProblem(404, "not_found");
	const candidateId =
		scope.task === "profile" ? scope.candidateId : round?.candidateId;
	const candidate = candidateId
		? await lockCandidacy(tx, driveId, candidateId)
		: undefined;
	const staff = await lockStaff(tx, actorId, domains);
	if (staff?.role !== (scope.task === "questions" ? "panelist" : "hr"))
		throw new InterviewProblem(403, "forbidden");

	const facts: ScopeFacts = {
		task: scope.task,
		driveId,
		candidateId: candidateId ?? null,
		roundId: round?.id ?? null,
	};
	if (scope.task === "profile" && candidate?.reviewState !== "draft")
		return { ...facts, reason: "source_missing" };
	let criteria: typeof interviewAssessment.$inferSelect.criteria | undefined;
	if (round) {
		[round] = await tx
			.select()
			.from(interviewRound)
			.where(
				and(
					eq(interviewRound.id, round.id),
					eq(interviewRound.panelistId, actorId),
				),
			)
			.for("share");
		if (!round) throw new InterviewProblem(404, "not_found");
		if (
			round.state !== "scheduled" &&
			round.state !== "active" &&
			round.state !== "awaiting_feedback"
		)
			return { ...facts, reason: "round_closed" };
		if (round.level === "l2") {
			await requireNoPendingReview(tx, round);
			if (!(await currentPassingL1(tx, round)))
				return { ...facts, reason: "round_closed" };
		}
		const [assessment] = await tx
			.select({ criteria: interviewAssessment.criteria })
			.from(interviewAssessment)
			.where(eq(interviewAssessment.roundId, round.id));
		criteria = assessment?.criteria;
		if (!criteria) return { ...facts, reason: "criteria_missing" };
	}

	const limit = (round ? 12 : 24) * 1024;
	const job =
		scope.task === "profile" ? null : await jobSource(tx, driveId, limit);
	if (scope.task !== "profile" && !job?.input.text)
		return { ...facts, reason: "source_missing" };
	const resume =
		candidate && (await getDocument(tx, driveId, candidate.sourceId, "resume"));
	const resumeText =
		resume && resume.parseState === "succeeded" ? resume.text : null;
	const resumeInput = resumeText
		? boundedText(
				round
					? omitContact(resumeText, [
							candidate?.name ?? "",
							resume?.suggestions?.name ?? "",
						])
					: resumeText,
				limit,
			)
		: undefined;
	if (scope.task !== "skills" && !resumeInput?.text)
		return { ...facts, reason: "source_missing" };

	const versions: SourceVersions = {};
	const sourceDigests: string[] = [];
	if (resume && resumeText && resumeInput) {
		const digest = round
			? boundedText(resumeText, limit).digest
			: resumeInput.digest;
		versions.resume = { id: resume.id, generation: resume.generation, digest };
		sourceDigests.push(digest);
	}
	if (job) {
		versions.job = job.version;
		sourceDigests.push(job.input.digest);
	}
	let data: PromptData;
	if (round && criteria && job && resumeInput) {
		versions.assignment = {
			roundId: round.id,
			level: round.level,
			panelistId: actorId,
			criteria: hash(
				JSON.stringify([
					criteria.skillRevision,
					criteria.skills.map(({ id, name }) => [id, name]),
					criteria.reviewedAt,
				]),
			),
		};
		data = questionsPrompt(
			resumeInput.text,
			boundedText(omitContact(job.input.text, [candidate?.name ?? ""]), limit)
				.text,
			round.level,
			criteria.skills,
		);
	} else if (job) {
		data = skillsPrompt(job.input.text);
	} else if (resumeInput) {
		data = profilePrompt(resumeInput.text);
	} else {
		return { ...facts, reason: "source_missing" };
	}

	const fingerprint = hash(
		JSON.stringify([
			scope.task,
			promptVersion,
			schemaVersion,
			config.model,
			versions,
			data,
			...(config.mode === "approved"
				? [config.mode, config.reference, config.project]
				: config.mode === "local"
					? [config.mode, config.baseURL]
					: []),
		]),
	);
	return {
		...facts,
		source: {
			versions,
			data,
			sourceDigests,
			fingerprint,
			limited: Boolean(job?.input.limited || resumeInput?.limited),
			explicitYears:
				data.task === "profile" && resumeText
					? explicitResumeYears(resumeText)
					: null,
		},
		reason: round?.state === "awaiting_feedback" ? "round_closed" : undefined,
	};
}

export function generationBlock(
	resolved: ResolvedPreparation,
	config: PreparationConfig,
) {
	if (config.mode === "disabled") return "disabled";
	if (resolved.reason) return resolved.reason;
	if (
		config.mode === "synthetic" &&
		resolved.source &&
		!isSynthetic(resolved.source.data, resolved.source.sourceDigests)
	)
		return "synthetic_only";
	return undefined;
}
