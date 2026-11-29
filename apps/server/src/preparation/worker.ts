import { randomUUID } from "node:crypto";
import type {
	PreparationFailure,
	PreparationProposal,
} from "@studio/contracts";
import {
	and,
	asc,
	eq,
	gte,
	inArray,
	isNotNull,
	lt,
	notExists,
	sql,
} from "drizzle-orm";
import { fromDrizzle, type Job, type PgBoss } from "pg-boss";
import { z } from "zod";
import { InterviewProblem } from "../interviews/problem.ts";
import type { Database, Transaction } from "../interviews/store.ts";
import { logger } from "../logger.ts";
import {
	type PreparationConfig,
	preparationDeadline,
	preparationQueueOptions,
	preparationRetention,
} from "./config.ts";
import {
	type PreparationProvider,
	PreparationProviderError,
	type ProviderResult,
	providerFailure,
} from "./provider.ts";
import {
	lockQueue,
	type RequestRow,
	requestMatches,
	requestQueue,
	scopeFromRequest,
} from "./requests.ts";
import { pendingPreparation, retirePreparation } from "./retire.ts";
import {
	preparationProposal,
	preparationReceipt,
	preparationRequest,
	preparationRun,
} from "./schema.ts";
import {
	generationBlock,
	type ResolvedPreparation,
	resolvePreparation,
} from "./sources.ts";
import { validateProposal } from "./validation.ts";

type WorkerOptions = {
	config: PreparationConfig;
	domains: ReadonlySet<string>;
	queue: Pick<PgBoss, "findJobs">;
	provider?: PreparationProvider;
	shutdown: AbortSignal;
};

const payload = z.strictObject({ requestId: z.uuid() });
const requestId = (id: string) => eq(preparationRequest.id, id);
const terminalTime = sql`clock_timestamp()`;

async function resolve(
	tx: Transaction,
	row: RequestRow,
	options: WorkerOptions,
): Promise<ResolvedPreparation> {
	try {
		return await resolvePreparation(
			tx,
			scopeFromRequest(row),
			row.requesterId,
			options.domains,
			options.config,
		);
	} catch (error) {
		if (
			!(error instanceof InterviewProblem) ||
			![403, 404, 409].includes(error.status)
		)
			throw error;
		return {
			task: row.task,
			driveId: row.driveId,
			candidateId: row.candidateId,
			roundId: row.roundId,
			reason: "round_closed",
		};
	}
}

function noDispatch(
	row: RequestRow,
	resolved: ResolvedPreparation,
	options: WorkerOptions,
) {
	const block = generationBlock(resolved, options.config);
	if (block && block !== "source_missing" && block !== "criteria_missing")
		return { status: "unavailable", reason: block } as const;
	if (!requestMatches(row, resolved))
		return { status: "source_changed" } as const;
	if (!options.provider)
		return { status: "unavailable", reason: "authentication" } as const;
}

async function claim(
	database: Database,
	id: string,
	job: Job<unknown>,
	options: WorkerOptions,
) {
	return database.transaction(async (tx) => {
		const [row] = await tx
			.select()
			.from(preparationRequest)
			.where(and(requestId(id), pendingPreparation));
		if (!row || requestQueue(row.task) !== job.name || job.id !== id) return;
		const resolved = await resolve(tx, row, options);
		await lockQueue(tx, row.task);
		const [current] = await tx
			.select()
			.from(preparationRequest)
			.where(and(requestId(id), pendingPreparation))
			.for("update");
		if (!current) return;
		const [existingRun] = await tx
			.select({ id: preparationRun.id })
			.from(preparationRun)
			.where(
				and(
					eq(preparationRun.requestId, id),
					gte(preparationRun.retry, job.retryCount),
				),
			);
		if (existingRun) return;
		const blocked = noDispatch(current, resolved, options);
		if (blocked || !resolved.source) {
			await retirePreparation(tx, requestId(id), {
				...blocked,
				preserveReady: true,
			});
			return;
		}
		const token = randomUUID();
		await tx
			.update(preparationRun)
			.set({ status: "failed", reason: "interrupted" })
			.where(
				and(
					eq(preparationRun.requestId, id),
					eq(preparationRun.status, "generating"),
				),
			);
		await tx
			.update(preparationRequest)
			.set({ status: "generating", claim: token, reason: null })
			.where(requestId(id));
		await tx.insert(preparationRun).values({
			id: token,
			requestId: id,
			queueMs: Math.max(0, Date.now() - current.createdAt.getTime()),
			retry: job.retryCount,
		});
		return { row: current, token, source: resolved.source };
	});
}

type Outcome =
	| { proposal: PreparationProposal; result: ProviderResult }
	| { failure: PreparationProviderError; result?: ProviderResult };

async function complete(
	database: Database,
	row: RequestRow,
	token: string,
	outcome: Outcome,
	providerMs: number,
	job: Job<unknown>,
	options: WorkerOptions,
) {
	return database.transaction(async (tx) => {
		const resolved = await resolve(tx, row, options);
		await lockQueue(tx, row.task);
		const [current] = await tx
			.select()
			.from(preparationRequest)
			.where(
				and(
					requestId(row.id),
					pendingPreparation,
					eq(preparationRequest.claim, token),
				),
			)
			.for("update");

		let blocked:
			| {
					status: "unavailable" | "source_changed";
					reason?: PreparationFailure;
			  }
			| undefined = noDispatch(row, resolved, options);
		if (current && !blocked) {
			const [activeJob] = await options.queue.findJobs(job.name, {
				id: job.id,
				limit: 1,
				db: fromDrizzle(tx, sql),
			});
			if (
				activeJob?.state !== "active" ||
				activeJob.retryCount !== job.retryCount
			)
				blocked = { status: "unavailable", reason: "interrupted" };
		}
		let status: RequestRow["status"] = "retired";
		let reason: PreparationFailure | undefined;
		let retry = false;
		if (current && blocked) {
			({ status, reason } = { reason: undefined, ...blocked });
		} else if (current) {
			const failure =
				"failure" in outcome
					? outcome.failure
					: job.signal.aborted || options.shutdown.aborted
						? new PreparationProviderError("interrupted", true)
						: undefined;
			if (failure) {
				status = "failed";
				reason = failure.category;
				retry =
					failure.retryable &&
					job.retryCount < preparationQueueOptions.retryLimit;
			} else if ("proposal" in outcome) {
				status = "ready";
				await retirePreparation(
					tx,
					and(
						eq(preparationRequest.task, row.task),
						eq(preparationRequest.scopeId, row.scopeId),
						eq(preparationRequest.status, "ready"),
					),
				);
				await tx
					.insert(preparationProposal)
					.values({ requestId: row.id, content: outcome.proposal });
			}
		}
		await tx
			.update(preparationRun)
			.set({
				...(current && { status, reason: reason ?? null }),
				providerMs,
				inputTokens: outcome.result?.inputTokens,
				outputTokens: outcome.result?.outputTokens,
			})
			.where(eq(preparationRun.id, token));
		if (current)
			await tx
				.update(preparationRequest)
				.set({
					status: retry ? "queued" : status,
					reason: retry ? null : (reason ?? null),
					claim: null,
					finishedAt: retry ? null : terminalTime,
				})
				.where(requestId(row.id));
		return { retry, status, reason };
	});
}

export async function processPreparation(
	database: Database,
	job: Job<unknown>,
	options: WorkerOptions,
) {
	const parsed = payload.safeParse(job.data);
	if (!parsed.success) return;
	const dispatch = await claim(database, parsed.data.requestId, job, options);
	if (!dispatch || !options.provider) return;
	const { row, token, source } = dispatch;
	const signal = AbortSignal.any([
		job.signal,
		options.shutdown,
		AbortSignal.timeout(preparationDeadline),
	]);
	const started = performance.now();
	let result: ProviderResult | undefined;
	let outcome: Outcome;
	try {
		signal.throwIfAborted();
		result = await options.provider(source.data, source.sourceDigests, signal);
		signal.throwIfAborted();
		outcome = {
			proposal: validateProposal(
				source.data,
				result.output,
				source.explicitYears,
			),
			result,
		};
	} catch (error) {
		outcome = { failure: providerFailure(error, signal), result };
	}
	const settled = await complete(
		database,
		row,
		token,
		outcome,
		Math.round(performance.now() - started),
		job,
		options,
	);
	if (settled.reason)
		logger.info(
			{
				requestId: row.correlationId,
				preparationId: row.id,
				runId: token,
				category: settled.reason,
			},
			"Preparation run finished",
		);
	if (settled.retry) throw new Error("Retryable preparation failure");
}

export async function reconcilePreparation(
	database: Database,
	options: WorkerOptions,
) {
	const pending = await database
		.select()
		.from(preparationRequest)
		.where(pendingPreparation)
		.orderBy(asc(preparationRequest.createdAt))
		.limit(60);
	for (const row of pending) {
		const disabled = options.config.mode === "disabled" || !options.provider;
		if (!disabled && Date.now() - row.createdAt.getTime() < 10_000) continue;
		if (!disabled) {
			const [job] = await options.queue.findJobs(requestQueue(row.task), {
				id: row.id,
				limit: 1,
			});
			if (
				job &&
				(job.state === "created" ||
					job.state === "retry" ||
					job.state === "active")
			)
				continue;
		}
		await database.transaction(async (tx) => {
			await retirePreparation(tx, requestId(row.id), {
				status: "unavailable",
				preserveReady: true,
				reason: disabled
					? options.config.mode === "disabled"
						? "disabled"
						: "authentication"
					: "interrupted",
			});
		});
	}
}

export async function sweepPreparation(database: Database, now = new Date()) {
	const cutoff = new Date(now.getTime() - preparationRetention * 1000);
	await database.transaction(async (tx) => {
		const expired = await tx
			.select({ id: preparationProposal.requestId })
			.from(preparationProposal)
			.where(lt(preparationProposal.createdAt, cutoff))
			.orderBy(asc(preparationProposal.createdAt))
			.limit(100);
		if (expired.length)
			await retirePreparation(
				tx,
				inArray(
					preparationRequest.id,
					expired.map(({ id }) => id),
				),
			);
		await tx
			.delete(preparationRun)
			.where(
				inArray(
					preparationRun.id,
					tx
						.select({ id: preparationRun.id })
						.from(preparationRun)
						.where(lt(preparationRun.startedAt, cutoff))
						.orderBy(asc(preparationRun.startedAt))
						.limit(100),
				),
			);
		await tx.execute(sql`
			delete from ${preparationReceipt}
			where (actor_id, task, scope_id, command_id) in (
				select actor_id, task, scope_id, command_id from ${preparationReceipt}
				where accepted_at < ${cutoff.toISOString()}::timestamptz order by accepted_at limit 100 for update skip locked
			)
		`);
		await tx.delete(preparationRequest).where(
			inArray(
				preparationRequest.id,
				tx
					.select({ id: preparationRequest.id })
					.from(preparationRequest)
					.where(
						and(
							isNotNull(preparationRequest.finishedAt),
							lt(preparationRequest.finishedAt, cutoff),
							notExists(
								tx
									.select({ id: preparationReceipt.requestId })
									.from(preparationReceipt)
									.where(
										eq(preparationReceipt.requestId, preparationRequest.id),
									),
							),
						),
					)
					.orderBy(asc(preparationRequest.finishedAt))
					.limit(100)
					.for("update", { skipLocked: true }),
			),
		);
	});
}
