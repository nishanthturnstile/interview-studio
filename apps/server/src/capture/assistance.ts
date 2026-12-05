import { randomUUID } from "node:crypto";
import {
	type assistanceRequestSchema,
	type assistanceReviewSchema,
	type assistanceViewSchema,
	workspaceCodeSchema,
} from "@studio/contracts";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { fromDrizzle, type Job, type PgBoss } from "pg-boss";
import { z } from "zod";
import { InterviewProblem } from "../interviews/problem.ts";
import {
	interviewArtifactRevision,
	interviewAssessment,
} from "../interviews/schema.ts";
import {
	commandReceipt,
	type Database,
	hash,
	type InterviewConfig,
	type Transaction,
} from "../interviews/store.ts";
import { providerFailure } from "../preparation/provider.ts";
import { workerHeartbeat } from "../schema.ts";
import type { StaffSessionIdentity } from "../staff/session-access.ts";
import {
	type AssistancePrompt,
	type AssistanceProvider,
	assistanceConfig,
	assistanceHeartbeatName,
	assistancePromptRevision,
	assistanceQueues,
	localAssistancePromptRevision,
	validateDrafts,
} from "./assistance-provider.ts";
import {
	assignedEvidenceRound,
	ensureTemporaryContent,
	temporaryOpen,
} from "./evidence.ts";
import {
	askedQuestion,
	captureSegment,
	interviewAssistanceProposal,
	interviewAssistanceRequest,
	interviewCaptureContent,
	stagedEvidence,
} from "./schema.ts";

type Request = typeof interviewAssistanceRequest.$inferSelect;
type Choice = Pick<Request, "task" | "askedIds" | "segmentIds" | "evidenceIds">;
type ModelConfig = Pick<InterviewConfig, "domains">;
const maxPending = 8;
const recentRequests = 12;
const stale = () => new InterviewProblem(409, "evidence_changed");
const unavailable = () => new InterviewProblem(503, "unavailable");
const notFound = () => new InterviewProblem(404, "not_found");

async function assistanceAvailability(
	tx: Transaction,
	config = assistanceConfig(),
) {
	if (config.mode === "disabled") return "disabled";
	if (config.mode === "fake") return "ready";
	if (!config.approval && !config.local) return "setup";
	const [worker] = await tx
		.select({ name: workerHeartbeat.name })
		.from(workerHeartbeat)
		.where(
			and(
				eq(workerHeartbeat.name, assistanceHeartbeatName(config)),
				sql`${workerHeartbeat.seenAt} > clock_timestamp() - interval '12 seconds'`,
			),
		);
	return worker ? "ready" : "worker";
}

async function promptFor(
	tx: Transaction,
	round: { id: string; level: "l1" | "l2" },
	choice: Choice,
) {
	const id = round.id;
	const [assessment] = await tx
		.select({ criteria: interviewAssessment.criteria })
		.from(interviewAssessment)
		.where(eq(interviewAssessment.roundId, id));
	if (!assessment) throw notFound();
	const asked = choice.askedIds.length
		? await tx
				.select()
				.from(askedQuestion)
				.where(
					and(
						eq(askedQuestion.roundId, id),
						inArray(askedQuestion.id, choice.askedIds),
					),
				)
				.orderBy(askedQuestion.id)
		: [];
	const segments = choice.segmentIds.length
		? await tx
				.select({
					id: captureSegment.id,
					text: captureSegment.text,
					source: captureSegment.source,
					speaker: captureSegment.speaker,
					uncertain: captureSegment.uncertain,
				})
				.from(captureSegment)
				.where(
					and(
						eq(captureSegment.roundId, id),
						eq(captureSegment.gap, false),
						inArray(captureSegment.id, choice.segmentIds),
					),
				)
				.orderBy(captureSegment.id)
		: [];
	const selected = choice.evidenceIds.length
		? await tx
				.select({ id: stagedEvidence.id, content: stagedEvidence.content })
				.from(stagedEvidence)
				.where(
					and(
						eq(stagedEvidence.roundId, id),
						inArray(stagedEvidence.id, choice.evidenceIds),
					),
				)
				.orderBy(stagedEvidence.id)
		: [];
	if (
		asked.length !== choice.askedIds.length ||
		segments.length !== choice.segmentIds.length ||
		selected.length !== choice.evidenceIds.length
	)
		throw stale();
	const sources: AssistancePrompt["sources"] = segments.map((segment) => ({
		id: segment.id,
		kind: segment.uncertain
			? `transcript from ${segment.source} microphone (speaker unverified)`
			: `transcript attributed to ${segment.speaker ?? segment.source}`,
		text: segment.text.slice(0, 1200),
	}));
	for (const { id: evidenceId, content } of selected) {
		if (content.kind === "artifact") {
			if (content.artifactKind !== "code")
				throw new InterviewProblem(400, "invalid_input");
			const [code] = await tx
				.select({ payload: interviewArtifactRevision.payload })
				.from(interviewArtifactRevision)
				.where(
					and(
						eq(interviewArtifactRevision.roundId, id),
						eq(interviewArtifactRevision.id, content.revisionId),
						eq(interviewArtifactRevision.kind, "code"),
					),
				);
			if (!code) throw stale();
			const { language, source } = workspaceCodeSchema.parse(code.payload);
			sources.push({
				id: evidenceId,
				kind: "saved code",
				text: `${language}\n${source.slice(0, 3000)}`,
			});
		} else {
			sources.push({ id: evidenceId, kind: content.kind, text: content.text });
		}
	}
	const prompt: AssistancePrompt = {
		task: choice.task,
		level: round.level,
		skills: assessment.criteria.skills.map(({ id, name }) => ({ id, name })),
		asked: asked.map((question) => ({
			id: question.id,
			text: question.text,
			skillIds: question.skillIds,
			sources: question.segmentIds.filter((id) =>
				choice.segmentIds.includes(id),
			),
		})),
		sources,
	};
	if (Buffer.byteLength(JSON.stringify(prompt)) > 34_000)
		throw new InterviewProblem(400, "invalid_input");
	const fingerprint = hash(
		JSON.stringify({ prompt, asked, segments, selected }),
	);
	return {
		prompt,
		fingerprint,
		skillRevision: assessment.criteria.skillRevision,
	};
}

export function requestAssistance(
	database: Database,
	queue: PgBoss,
	config: InterviewConfig,
	identity: StaffSessionIdentity,
	id: string,
	input: z.infer<typeof assistanceRequestSchema>,
) {
	return database.transaction(async (tx) => {
		const receipt = await commandReceipt(
			tx,
			config,
			{ actor: "staff", actorId: identity.userId },
			input,
			`assistance:${id}`,
		);
		const round = await assignedEvidenceRound(tx, config, identity, id, true);
		if (receipt.previous) {
			if (!receipt.matches)
				throw new InterviewProblem(409, "idempotency_conflict");
			return { id: receipt.previous.resourceId };
		}
		const configured = assistanceConfig();
		if ((await assistanceAvailability(tx, configured)) !== "ready")
			throw unavailable();
		if (input.task === "follow_up" && round.state !== "active")
			throw new InterviewProblem(409, "invalid_transition");
		const current = await ensureTemporaryContent(tx, id);
		const snapshot = await promptFor(tx, round, input);
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtext(${assistanceQueues[input.task]}))`,
		);
		// Retire expired jobs before checking the per-round and queue caps.
		await tx
			.update(interviewAssistanceRequest)
			.set({
				status: "failed",
				failure: "timeout",
				finishedAt: sql`clock_timestamp()`,
				claim: null,
				sessionId: null,
			})
			.where(
				and(
					eq(interviewAssistanceRequest.roundId, id),
					isNull(interviewAssistanceRequest.finishedAt),
					sql`${interviewAssistanceRequest.deadline} <= clock_timestamp()`,
				),
			);
		const pending = await tx
			.select({ round: interviewAssistanceRequest.roundId })
			.from(interviewAssistanceRequest)
			.where(
				and(
					eq(interviewAssistanceRequest.task, input.task),
					isNull(interviewAssistanceRequest.finishedAt),
					sql`${interviewAssistanceRequest.deadline} > clock_timestamp()`,
				),
			)
			.limit(maxPending);
		if (
			pending.length >= maxPending ||
			pending.some((item) => item.round === id)
		)
			throw new InterviewProblem(429, "unavailable");
		const requestId = randomUUID();
		await tx.insert(interviewAssistanceRequest).values({
			id: requestId,
			roundId: id,
			requester: identity.userId,
			sessionId: identity.sessionId,
			task: input.task,
			askedIds: input.askedIds,
			segmentIds: input.segmentIds,
			evidenceIds: input.evidenceIds,
			generation: current.generation,
			fingerprint: snapshot.fingerprint,
			skillRevision: snapshot.skillRevision,
			model: configured.model,
			promptRevision: configured.local
				? localAssistancePromptRevision
				: assistancePromptRevision,
			deadline: sql`clock_timestamp() + interval '45 seconds'`,
		});
		if (
			!(await queue.send(
				assistanceQueues[input.task],
				{ requestId },
				{ id: requestId, db: fromDrizzle(tx, sql) },
			))
		)
			throw unavailable();
		await receipt.record(requestId);
		return { id: requestId };
	});
}

type AssistanceView = z.infer<typeof assistanceViewSchema>;
export function readAssistance(
	database: Database,
	config: InterviewConfig,
	identity: StaffSessionIdentity,
	id: string,
) {
	return database.transaction(
		async (tx): Promise<AssistanceView> => {
			const round = await assignedEvidenceRound(tx, config, identity, id);
			const configured = assistanceConfig();
			const availability = await assistanceAvailability(tx, configured);
			const enabled = availability === "ready";
			const fixture = configured.mode === "fake";
			const canFollowUp = enabled && round.state === "active";
			const [content] = await tx
				.select({ roundId: interviewCaptureContent.roundId })
				.from(interviewCaptureContent)
				.where(and(eq(interviewCaptureContent.roundId, id), temporaryOpen));
			if (!content)
				return { enabled, canFollowUp, availability, fixture, requests: [] };
			const items = await tx
				.select()
				.from(interviewAssistanceRequest)
				.where(eq(interviewAssistanceRequest.roundId, id))
				.orderBy(desc(interviewAssistanceRequest.createdAt))
				.limit(recentRequests);
			const proposals = items.length
				? await tx
						.select()
						.from(interviewAssistanceProposal)
						.where(
							inArray(
								interviewAssistanceProposal.requestId,
								items.map(({ id }) => id),
							),
						)
						.orderBy(interviewAssistanceProposal.id)
				: [];
			return {
				enabled,
				availability,
				fixture,
				canFollowUp,
				requests: items.map((item) => ({
					id: item.id,
					task: item.task,
					status: item.status,
					failure: item.failure,
					proposals: proposals
						.filter((proposal) => proposal.requestId === item.id)
						.map(({ id, state, value }) => ({ ...value, id, state })),
				})),
			};
		},
		{ accessMode: "read only", isolationLevel: "repeatable read" },
	);
}

export function reviewAssistance(
	database: Database,
	config: InterviewConfig,
	identity: StaffSessionIdentity,
	id: string,
	input: z.infer<typeof assistanceReviewSchema>,
) {
	return database.transaction(async (tx) => {
		const receipt = await commandReceipt(
			tx,
			config,
			{ actor: "staff", actorId: identity.userId },
			input,
			`assistance-review:${id}`,
		);
		const round = await assignedEvidenceRound(tx, config, identity, id, true);
		const [current] = await tx
			.select()
			.from(interviewCaptureContent)
			.where(and(eq(interviewCaptureContent.roundId, id), temporaryOpen));
		if (!current) throw notFound();
		const [row] = await tx
			.select({
				proposal: interviewAssistanceProposal,
				request: interviewAssistanceRequest,
			})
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
					eq(interviewAssistanceProposal.id, input.proposalId),
					eq(interviewAssistanceRequest.roundId, id),
					eq(interviewAssistanceRequest.status, "ready"),
				),
			);
		if (!row) throw notFound();
		if (receipt.previous) {
			if (!receipt.matches)
				throw new InterviewProblem(409, "idempotency_conflict");
			return { id: row.proposal.id };
		}
		if (
			row.proposal.state !== "untouched" &&
			!(row.proposal.state === "applied" && input.action === "apply")
		)
			throw stale();
		if (input.action === "apply") {
			const live = await promptFor(tx, round, row.request);
			if (
				live.fingerprint !== row.request.fingerprint ||
				current.generation !== row.request.generation
			)
				throw stale();
		}
		await tx
			.update(interviewAssistanceProposal)
			.set({ state: input.action === "apply" ? "applied" : "dismissed" })
			.where(eq(interviewAssistanceProposal.id, input.proposalId));
		await receipt.record(input.proposalId);
		return { id: input.proposalId };
	});
}

async function lockedPrompt(
	tx: Transaction,
	config: ModelConfig,
	request: Request,
) {
	if (!request.sessionId) return;
	try {
		const round = await assignedEvidenceRound(
			tx,
			config,
			{ userId: request.requester, sessionId: request.sessionId },
			request.roundId,
			true,
		);
		if (request.task === "follow_up" && round.state !== "active") return;
		const [content] = await tx
			.select()
			.from(interviewCaptureContent)
			.where(
				and(
					eq(interviewCaptureContent.roundId, request.roundId),
					temporaryOpen,
				),
			);
		if (content?.generation !== request.generation) return;
		const snapshot = await promptFor(tx, round, request);
		if (
			snapshot.fingerprint === request.fingerprint &&
			snapshot.skillRevision === request.skillRevision
		)
			return snapshot.prompt;
	} catch (error) {
		if (!(error instanceof InterviewProblem)) throw error;
	}
}

export async function processAssistance(
	database: Database,
	job: Job<unknown>,
	runtime: {
		provider?: AssistanceProvider;
		domains: ReadonlySet<string>;
		shutdown: AbortSignal;
		model: string;
		local?: ReturnType<typeof assistanceConfig>["local"];
	},
) {
	const { requestId } = z.object({ requestId: z.uuid() }).parse(job.data);
	const [request] = await database
		.select()
		.from(interviewAssistanceRequest)
		.where(
			and(
				eq(interviewAssistanceRequest.id, requestId),
				eq(interviewAssistanceRequest.status, "queued"),
			),
		);
	if (
		!request ||
		runtime.shutdown.aborted ||
		job.signal.aborted ||
		job.id !== requestId ||
		job.name !== assistanceQueues[request.task]
	)
		return;
	const claim = randomUUID();
	const scope = eq(interviewAssistanceRequest.id, request.id);
	const prompt = await database.transaction(async (tx) => {
		const resolved = await lockedPrompt(tx, runtime, request);
		const [running] = await tx
			.update(interviewAssistanceRequest)
			.set({ status: "running", claim })
			.where(
				and(
					scope,
					eq(interviewAssistanceRequest.status, "queued"),
					sql`${interviewAssistanceRequest.deadline} > clock_timestamp()`,
				),
			)
			.returning({ id: interviewAssistanceRequest.id });
		if (!running) return;
		if (
			resolved &&
			runtime.provider &&
			runtime.model === request.model &&
			request.promptRevision ===
				(runtime.local
					? localAssistancePromptRevision
					: assistancePromptRevision)
		)
			return resolved;
		await tx
			.update(interviewAssistanceRequest)
			.set({
				status: resolved ? "failed" : "stale",
				failure: resolved ? "disabled" : "stale",
				claim: null,
				sessionId: null,
				finishedAt: sql`clock_timestamp()`,
			})
			.where(scope);
	});
	if (!prompt || !runtime.provider) return;
	const signal = AbortSignal.any([
		runtime.shutdown,
		job.signal,
		AbortSignal.timeout(
			Math.min(20_000, Math.max(1, request.deadline.getTime() - Date.now())),
		),
	]);
	const started = performance.now();
	const result = await runtime
		.provider(prompt, signal)
		.then((value) => ({
			drafts: validateDrafts(prompt, value.output),
			inputTokens: value.inputTokens,
			outputTokens: value.outputTokens,
		}))
		.catch((error: unknown) => ({
			failure: providerFailure(error, signal).category,
		}));
	await database.transaction(async (tx) => {
		const resolved = await lockedPrompt(tx, runtime, request);
		const failure = !resolved
			? "stale"
			: signal.aborted
				? "interrupted"
				: "failure" in result
					? result.failure
					: null;
		const [completed] = await tx
			.update(interviewAssistanceRequest)
			.set({
				status: failure === "stale" ? "stale" : failure ? "failed" : "ready",
				failure,
				claim: null,
				sessionId: null,
				finishedAt: sql`clock_timestamp()`,
				runMs: Math.round(performance.now() - started),
				inputTokens: "inputTokens" in result ? result.inputTokens : undefined,
				outputTokens:
					"outputTokens" in result ? result.outputTokens : undefined,
			})
			.where(
				and(
					scope,
					eq(interviewAssistanceRequest.claim, claim),
					sql`${interviewAssistanceRequest.deadline} > clock_timestamp()`,
				),
			)
			.returning({ id: interviewAssistanceRequest.id });
		if (completed && !failure && "drafts" in result && result.drafts.length)
			await tx
				.insert(interviewAssistanceProposal)
				.values(result.drafts.map((value) => ({ requestId, value })));
	});
}

export async function closeAssistance(tx: Transaction, id: string) {
	const scope = eq(interviewAssistanceRequest.roundId, id);
	await tx
		.delete(interviewAssistanceProposal)
		.where(
			inArray(
				interviewAssistanceProposal.requestId,
				tx
					.select({ id: interviewAssistanceRequest.id })
					.from(interviewAssistanceRequest)
					.where(scope),
			),
		);
	await tx
		.update(interviewAssistanceRequest)
		.set({
			status: sql`case when ${interviewAssistanceRequest.finishedAt} is null then 'stale' else ${interviewAssistanceRequest.status} end`,
			finishedAt: sql`coalesce(${interviewAssistanceRequest.finishedAt}, clock_timestamp())`,
			claim: null,
			sessionId: null,
			askedIds: [],
			segmentIds: [],
			evidenceIds: [],
			fingerprint: "",
		})
		.where(scope);
}

export async function sweepAssistance(database: Database, enabled: boolean) {
	const candidates = await database
		.select({ id: interviewAssistanceRequest.id })
		.from(interviewAssistanceRequest)
		.where(
			and(
				isNull(interviewAssistanceRequest.finishedAt),
				enabled
					? sql`${interviewAssistanceRequest.deadline} <= clock_timestamp()`
					: undefined,
			),
		)
		.orderBy(interviewAssistanceRequest.deadline)
		.limit(25);
	if (candidates.length)
		await database
			.update(interviewAssistanceRequest)
			.set({
				status: "failed",
				failure: enabled ? "timeout" : "disabled",
				claim: null,
				sessionId: null,
				finishedAt: sql`clock_timestamp()`,
			})
			.where(
				and(
					inArray(
						interviewAssistanceRequest.id,
						candidates.map(({ id }) => id),
					),
					isNull(interviewAssistanceRequest.finishedAt),
				),
			);
	const due = await database
		.select({ id: interviewAssistanceRequest.id })
		.from(interviewAssistanceRequest)
		.where(
			and(
				isNotNull(interviewAssistanceRequest.finishedAt),
				sql`${interviewAssistanceRequest.finishedAt} < clock_timestamp() - interval '14 days'`,
			),
		)
		.orderBy(interviewAssistanceRequest.finishedAt)
		.limit(25);
	if (due.length)
		await database.delete(interviewAssistanceRequest).where(
			inArray(
				interviewAssistanceRequest.id,
				due.map(({ id }) => id),
			),
		);
}
