import type {
	CaptureSource,
	EvidenceContent,
	EvidenceView,
	evidenceCommandSchema,
	evidenceSelectionSchema,
} from "@studio/contracts";
import { and, asc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import type { z } from "zod";
import { InterviewProblem } from "../interviews/problem.ts";
import {
	interviewArtifactRevision,
	interviewAssessment,
	interviewRound,
} from "../interviews/schema.ts";
import {
	commandReceipt,
	type Database,
	type InterviewConfig,
	lockCandidacy,
	lockStaff,
	type Transaction,
} from "../interviews/store.ts";
import { requireNoPendingReview } from "../interviews/workflow.ts";
import { getStaff } from "../staff/roles.ts";
import {
	lockStaffSession,
	requireStaffSession,
	type StaffSessionIdentity,
} from "../staff/session-access.ts";
import { closeAssistance } from "./assistance.ts";
import { captureRetentionDays } from "./config.ts";
import {
	approvedEvidence,
	askedQuestion,
	captureSegment,
	interviewAssistanceProposal,
	interviewAssistanceRequest,
	interviewCaptureContent,
	stagedEvidence,
} from "./schema.ts";

export const temporaryOpen = sql`${interviewCaptureContent.closedAt} is null and ${interviewCaptureContent.expiresAt} > clock_timestamp()`;
const maxSelection = 20;
const maxAsked = 50;
const pageSize = 40;
const denied = () => new InterviewProblem(404, "not_found");
const changed = () => new InterviewProblem(409, "evidence_changed");
const invalid = () => new InterviewProblem(400, "invalid_input");

export async function assignedEvidenceRound(
	tx: Transaction,
	config: Pick<InterviewConfig, "domains">,
	identity: StaffSessionIdentity,
	id: string,
	write = false,
) {
	const match = and(
		eq(interviewRound.id, id),
		eq(interviewRound.panelistId, identity.userId),
	);
	let [round] = await tx.select().from(interviewRound).where(match);
	if (!round) throw denied();
	if (write) {
		await lockCandidacy(tx, round.driveId, round.candidateId);
		if (
			(await lockStaff(tx, identity.userId, config.domains))?.role !==
			"panelist"
		)
			throw denied();
		await lockStaffSession(tx, identity);
		[round] = await tx.select().from(interviewRound).where(match).for("update");
		if (!round) throw denied();
	} else if (
		(await getStaff(tx, identity.userId, config.domains))?.role !== "panelist"
	)
		throw denied();
	await requireStaffSession(tx, identity);
	if (round.state !== "active" && round.state !== "awaiting_feedback")
		throw denied();
	if (round.level === "l2") await requireNoPendingReview(tx, round);
	return round;
}

export async function ensureTemporaryContent(tx: Transaction, id: string) {
	const days = captureRetentionDays(process.env);
	await tx
		.insert(interviewCaptureContent)
		.values({
			roundId: id,
			expiresAt: sql`clock_timestamp() + make_interval(days => ${days})`,
		})
		.onConflictDoNothing();
	const [current] = await tx
		.select()
		.from(interviewCaptureContent)
		.where(and(eq(interviewCaptureContent.roundId, id), temporaryOpen));
	if (!current) throw new InterviewProblem(409, "unavailable");
	return current;
}

async function listStaged(tx: Transaction, id: string) {
	return tx
		.select()
		.from(stagedEvidence)
		.where(eq(stagedEvidence.roundId, id))
		.orderBy(asc(stagedEvidence.createdAt), asc(stagedEvidence.id))
		.limit(maxSelection);
}

export function readEvidence(
	database: Database,
	config: InterviewConfig,
	identity: StaffSessionIdentity,
	id: string,
	after?: string,
) {
	return database.transaction(
		async (tx): Promise<EvidenceView> => {
			await assignedEvidenceRound(tx, config, identity, id);
			const [current] = await tx
				.select({
					revision: interviewCaptureContent.selectionRevision,
					available: sql<boolean>`(${temporaryOpen})`,
				})
				.from(interviewCaptureContent)
				.where(eq(interviewCaptureContent.roundId, id));
			if (current && !current.available)
				return {
					revision: current.revision,
					expired: true,
					transcript: [],
					next: null,
					asked: [],
					selected: [],
				};
			if (!current)
				return {
					revision: 0,
					expired: false,
					transcript: [],
					next: null,
					asked: [],
					selected: [],
				};
			const withinAttempt = eq(captureSegment.roundId, id);
			const [anchor] = after
				? await tx
						.select({ time: captureSegment.startMs, id: captureSegment.id })
						.from(captureSegment)
						.where(and(withinAttempt, eq(captureSegment.id, after)))
				: [];
			if (after && !anchor) throw denied();
			const rows = await tx
				.select({
					id: captureSegment.id,
					source: sql<CaptureSource>`coalesce(${captureSegment.speaker}, ${captureSegment.source})`,
					startMs: captureSegment.startMs,
					endMs: captureSegment.endMs,
					text: captureSegment.text,
					uncertain: captureSegment.uncertain,
					gap: captureSegment.gap,
				})
				.from(captureSegment)
				.where(
					and(
						withinAttempt,
						anchor
							? or(
									gt(captureSegment.startMs, anchor.time),
									and(
										eq(captureSegment.startMs, anchor.time),
										gt(captureSegment.id, anchor.id),
									),
								)
							: undefined,
					),
				)
				.orderBy(asc(captureSegment.startMs), asc(captureSegment.id))
				.limit(pageSize + 1);
			const asked = await tx
				.select()
				.from(askedQuestion)
				.where(eq(askedQuestion.roundId, id))
				.orderBy(asc(askedQuestion.askedMs), asc(askedQuestion.id))
				.limit(maxAsked);
			const selected = await listStaged(tx, id);
			return {
				revision: current.revision,
				expired: false,
				transcript: rows.slice(0, pageSize),
				next: rows.length > pageSize ? (rows[pageSize - 1]?.id ?? null) : null,
				asked,
				selected,
			};
		},
		{ isolationLevel: "repeatable read", accessMode: "read only" },
	);
}

type EvidenceCommand = z.infer<typeof evidenceCommandSchema>;

function artifactRef(content: EvidenceContent) {
	return content.kind === "artifact"
		? { artifactKind: content.artifactKind, artifactId: content.revisionId }
		: {};
}

export function changeEvidence(
	database: Database,
	config: InterviewConfig,
	identity: StaffSessionIdentity,
	id: string,
	input: EvidenceCommand,
) {
	return database.transaction(async (tx) => {
		const receipt = await commandReceipt(
			tx,
			config,
			{ actor: "staff", actorId: identity.userId },
			input,
			`evidence:${id}`,
		);
		const round = await assignedEvidenceRound(tx, config, identity, id, true);
		if (receipt.previous) {
			if (!receipt.matches)
				throw new InterviewProblem(409, "idempotency_conflict");
			return { id: receipt.previous.resourceId };
		}
		const [assessment] = await tx
			.select()
			.from(interviewAssessment)
			.where(eq(interviewAssessment.roundId, id));
		if (!assessment) throw denied();
		const current = await ensureTemporaryContent(tx, id);
		if (input.revision !== current.selectionRevision) throw changed();
		let result = id;
		switch (input.action) {
			case "ask": {
				if (
					input.skillIds.some(
						(skill) =>
							!assessment.criteria.skills.some(({ id }) => id === skill),
					)
				)
					throw invalid();
				if (
					input.questionId &&
					!assessment.draft.questions.some(({ id }) => id === input.questionId)
				) {
					const [proposal] = await tx
						.select({ value: interviewAssistanceProposal.value })
						.from(interviewAssistanceProposal)
						.innerJoin(
							interviewAssistanceRequest,
							eq(
								interviewAssistanceRequest.id,
								interviewAssistanceProposal.requestId,
							),
						)
						.where(
							and(
								eq(interviewAssistanceProposal.id, input.questionId),
								eq(interviewAssistanceProposal.state, "applied"),
								eq(interviewAssistanceRequest.roundId, id),
							),
						);
					if (proposal?.value.kind !== "question") throw invalid();
				}
				const existing = await tx
					.select({ id: askedQuestion.id })
					.from(askedQuestion)
					.where(eq(askedQuestion.roundId, id))
					.limit(maxAsked);
				if (existing.length >= maxAsked) throw invalid();
				const [row] = await tx
					.insert(askedQuestion)
					.values({
						roundId: id,
						questionId: input.questionId,
						text: input.text,
						notes: input.notes,
						skillIds: input.skillIds,
						askedMs: Math.max(
							0,
							Date.now() - (round.startedAt?.getTime() ?? Date.now()),
						),
					})
					.returning({ id: askedQuestion.id });
				result = row.id;
				break;
			}
			case "link": {
				if (input.segmentIds.length) {
					const found = await tx
						.select({ id: captureSegment.id })
						.from(captureSegment)
						.where(
							and(
								eq(captureSegment.roundId, id),
								eq(captureSegment.gap, false),
								inArray(captureSegment.id, input.segmentIds),
							),
						);
					if (found.length !== input.segmentIds.length) throw invalid();
				}
				const [row] = await tx
					.update(askedQuestion)
					.set({ segmentIds: input.segmentIds, notes: input.notes })
					.where(
						and(eq(askedQuestion.roundId, id), eq(askedQuestion.id, input.id)),
					)
					.returning({ id: askedQuestion.id });
				if (!row) throw denied();
				result = row.id;
				break;
			}
			case "attribute": {
				const [row] = await tx
					.update(captureSegment)
					.set({ speaker: input.speaker, uncertain: input.speaker === null })
					.where(
						and(
							eq(captureSegment.roundId, id),
							eq(captureSegment.id, input.segmentId),
							eq(captureSegment.gap, false),
						),
					)
					.returning({ id: captureSegment.id });
				if (!row) throw denied();
				result = row.id;
				break;
			}
			case "remove": {
				const [row] = await tx
					.delete(stagedEvidence)
					.where(
						and(
							eq(stagedEvidence.roundId, id),
							eq(stagedEvidence.id, input.id),
						),
					)
					.returning({ id: stagedEvidence.id });
				if (!row) throw denied();
				result = row.id;
				break;
			}
			default: {
				const selected = await listStaged(tx, id);
				if (selected.length >= maxSelection) throw invalid();
				let content: EvidenceContent;
				switch (input.action) {
					case "excerpt": {
						const [segment] = await tx
							.select()
							.from(captureSegment)
							.where(
								and(
									eq(captureSegment.roundId, id),
									eq(captureSegment.id, input.segmentId),
								),
							);
						if (!segment || segment.gap || !segment.text.includes(input.text))
							throw invalid();
						content = {
							kind: "excerpt",
							segmentId: segment.id,
							text: input.text,
							speaker:
								input.speaker ??
								(segment.uncertain
									? undefined
									: (segment.speaker ?? segment.source)),
						};
						break;
					}
					case "artifact": {
						const [artifact] = await tx
							.select({ id: interviewArtifactRevision.id })
							.from(interviewArtifactRevision)
							.where(
								and(
									eq(interviewArtifactRevision.roundId, id),
									eq(interviewArtifactRevision.id, input.revisionId),
									eq(interviewArtifactRevision.kind, input.artifactKind),
								),
							);
						if (!artifact) throw invalid();
						content = {
							kind: "artifact",
							artifactKind: input.artifactKind,
							label: input.label,
							revisionId: artifact.id,
						};
						break;
					}
					case "summary":
						content = { kind: "summary", text: input.text };
						break;
					case "topic":
						if (round.level !== "l1") throw invalid();
						content = { kind: "topic", text: input.text };
						break;
				}
				const [row] = await tx
					.insert(stagedEvidence)
					.values({ roundId: id, content, ...artifactRef(content) })
					.returning({ id: stagedEvidence.id });
				result = row.id;
			}
		}
		await tx
			.update(interviewCaptureContent)
			.set({ selectionRevision: current.selectionRevision + 1 })
			.where(eq(interviewCaptureContent.roundId, id));
		await receipt.record(result);
		return { id: result };
	});
}

export async function closeTemporaryContent(tx: Transaction, id: string) {
	await tx
		.update(interviewCaptureContent)
		.set({
			generation: sql`${interviewCaptureContent.generation} + 1`,
			closedAt: sql`clock_timestamp()`,
		})
		.where(
			and(
				eq(interviewCaptureContent.roundId, id),
				isNull(interviewCaptureContent.closedAt),
			),
		);
	await closeAssistance(tx, id);
	await tx.delete(stagedEvidence).where(eq(stagedEvidence.roundId, id));
	await tx.delete(askedQuestion).where(eq(askedQuestion.roundId, id));
	await tx.delete(captureSegment).where(eq(captureSegment.roundId, id));
}

export async function submitEvidence(
	tx: Transaction,
	id: string,
	versionId: string,
	choice?: z.infer<typeof evidenceSelectionSchema>,
) {
	const selected = await listStaged(tx, id);
	const [current] = await tx
		.select({
			revision: interviewCaptureContent.selectionRevision,
			available: sql<boolean>`(${temporaryOpen})`,
		})
		.from(interviewCaptureContent)
		.where(eq(interviewCaptureContent.roundId, id));
	if (
		selected.length &&
		current?.available &&
		(!choice || choice.revision !== current.revision)
	)
		throw changed();
	if (
		choice?.include &&
		(!current?.available || choice.revision !== current.revision)
	)
		throw changed();
	if (choice?.include && selected.length)
		await tx.insert(approvedEvidence).values(
			selected.map((row) => ({
				roundId: id,
				versionId,
				content: row.content,
				...artifactRef(row.content),
			})),
		);
	await closeTemporaryContent(tx, id);
}

export function readApprovedEvidence(
	tx: Transaction,
	id: string,
	version: string,
) {
	return tx
		.select({ id: approvedEvidence.id, content: approvedEvidence.content })
		.from(approvedEvidence)
		.where(
			and(
				eq(approvedEvidence.roundId, id),
				eq(approvedEvidence.versionId, version),
			),
		)
		.orderBy(asc(approvedEvidence.createdAt), asc(approvedEvidence.id))
		.limit(maxSelection);
}

export async function carryEvidence(
	tx: Transaction,
	id: string,
	versionId: string,
	previousId: string,
	remove: string[],
) {
	const previous = await readApprovedEvidence(tx, id, previousId);
	if (remove.some((id) => !previous.some((row) => row.id === id)))
		throw invalid();
	const retained = previous.filter((item) => !remove.includes(item.id));
	if (retained.length)
		await tx.insert(approvedEvidence).values(
			retained.map((row) => ({
				roundId: id,
				versionId,
				content: row.content,
				...artifactRef(row.content),
			})),
		);
}

export function previewEvidenceArtifact(
	database: Database,
	config: InterviewConfig,
	identity: StaffSessionIdentity,
	id: string,
	kind: "code" | "board",
	revisionId: string,
) {
	return database.transaction(
		async (tx) => {
			await assignedEvidenceRound(tx, config, identity, id);
			const [content] = await tx
				.select({ available: sql<boolean>`(${temporaryOpen})` })
				.from(interviewCaptureContent)
				.where(eq(interviewCaptureContent.roundId, id));
			if (content && !content.available) throw denied();
			const [row] = await tx
				.select({
					revisionId: interviewArtifactRevision.id,
					kind: interviewArtifactRevision.kind,
					schemaVersion: interviewArtifactRevision.schemaVersion,
					sequence: interviewArtifactRevision.sequence,
					payload: interviewArtifactRevision.payload,
				})
				.from(interviewArtifactRevision)
				.where(
					and(
						eq(interviewArtifactRevision.roundId, id),
						eq(interviewArtifactRevision.id, revisionId),
						eq(interviewArtifactRevision.kind, kind),
					),
				);
			if (!row) throw denied();
			return row;
		},
		{ isolationLevel: "repeatable read", accessMode: "read only" },
	);
}

export async function citedArtifact(
	tx: Transaction,
	id: string,
	version: string,
	evidenceId: string,
) {
	const [row] = await tx
		.select({
			revisionId: interviewArtifactRevision.id,
			kind: interviewArtifactRevision.kind,
			schemaVersion: interviewArtifactRevision.schemaVersion,
			sequence: interviewArtifactRevision.sequence,
			payload: interviewArtifactRevision.payload,
		})
		.from(approvedEvidence)
		.innerJoin(
			interviewArtifactRevision,
			and(
				eq(approvedEvidence.roundId, interviewArtifactRevision.roundId),
				eq(approvedEvidence.artifactKind, interviewArtifactRevision.kind),
				eq(approvedEvidence.artifactId, interviewArtifactRevision.id),
			),
		)
		.where(
			and(
				eq(approvedEvidence.roundId, id),
				eq(approvedEvidence.versionId, version),
				eq(approvedEvidence.id, evidenceId),
			),
		);
	if (!row) throw denied();
	return row;
}
