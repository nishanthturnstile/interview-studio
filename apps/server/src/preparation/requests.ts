import type {
	PreparationCommand,
	PreparationTask,
	PreparationView,
} from "@studio/contracts";
import { and, count, desc, eq, gt, inArray, like, sql } from "drizzle-orm";
import { fromDrizzle, type PgBoss } from "pg-boss";
import { InterviewProblem } from "../interviews/problem.ts";
import { type Database, lock, type Transaction } from "../interviews/store.ts";
import {
	type PreparationConfig,
	preparationQueues,
	preparationRetention,
	promptVersion,
	schemaVersion,
} from "./config.ts";
import { pendingPreparation, retirePreparation } from "./retire.ts";
import {
	preparationProposal,
	preparationReceipt,
	preparationRequest,
} from "./schema.ts";
import {
	generationBlock,
	type PreparationScope,
	type ResolvedPreparation,
	resolvePreparation,
	scopeId,
} from "./sources.ts";

export type RequestRow = typeof preparationRequest.$inferSelect;
const currentProposal = sql`${preparationProposal.createdAt} > clock_timestamp() - make_interval(secs => ${preparationRetention})`;
export const requestQueue = (task: PreparationTask) =>
	task === "questions"
		? preparationQueues.questions
		: preparationQueues.profiles;
export const lockQueue = (tx: Transaction, task: PreparationTask) =>
	lock(tx, `preparation:admission:${requestQueue(task)}`);
const requestScope = (scope: PreparationScope) =>
	and(
		eq(preparationRequest.task, scope.task),
		eq(preparationRequest.scopeId, scopeId(scope)),
	);
export const requestMatches = (
	row: RequestRow,
	resolved: ResolvedPreparation,
) => row.fingerprint === resolved.source?.fingerprint;

function baseView(
	resolved: ResolvedPreparation,
	config: PreparationConfig,
): PreparationView {
	const reason = generationBlock(resolved, config);
	return {
		status: reason ? "unavailable" : "idle",
		canGenerate: !reason,
		limited: resolved.source?.limited ?? false,
		reason,
	};
}

async function proposalFor(tx: Transaction, row: RequestRow) {
	const [proposal] = await tx
		.select({ content: preparationProposal.content })
		.from(preparationProposal)
		.where(and(eq(preparationProposal.requestId, row.id), currentProposal));
	return proposal?.content;
}

async function replay(
	tx: Transaction,
	row: RequestRow,
	base: PreparationView,
	resolved: ResolvedPreparation,
): Promise<PreparationView> {
	if (
		row.status === "retired" ||
		row.status === "source_changed" ||
		row.status === "unavailable"
	)
		return { ...base, status: row.status, reason: row.reason ?? base.reason };
	if (!requestMatches(row, resolved))
		return { ...base, status: "source_changed" };
	const proposal =
		row.status === "ready" ? await proposalFor(tx, row) : undefined;
	return {
		...base,
		status: row.status === "ready" && !proposal ? "retired" : row.status,
		reason: row.reason ?? base.reason,
		proposal,
	};
}

async function heads(
	tx: Transaction,
	scope: PreparationScope,
	actorId: string,
) {
	const filter = and(
		requestScope(scope),
		scope.task === "questions"
			? eq(preparationRequest.requesterId, actorId)
			: undefined,
	);
	const [latest] = await tx
		.select()
		.from(preparationRequest)
		.where(filter)
		.orderBy(desc(preparationRequest.createdAt), desc(preparationRequest.id))
		.limit(1);
	const [ready] = await tx
		.select()
		.from(preparationRequest)
		.where(and(filter, eq(preparationRequest.status, "ready")));
	const [pending] = await tx
		.select()
		.from(preparationRequest)
		.where(and(filter, pendingPreparation));
	return { latest, ready, pending };
}

async function statusView(
	tx: Transaction,
	resolved: ResolvedPreparation,
	base: PreparationView,
	rows: Awaited<ReturnType<typeof heads>>,
): Promise<PreparationView> {
	const latest = rows.pending ?? rows.latest;
	if (!latest) return base;
	const view = await replay(tx, latest, base, resolved);
	if (
		view.proposal ||
		!rows.ready ||
		rows.ready.id === latest.id ||
		!requestMatches(rows.ready, resolved)
	)
		return view;
	return { ...view, proposal: await proposalFor(tx, rows.ready) };
}

export function readPreparation(
	database: Database,
	config: PreparationConfig,
	domains: ReadonlySet<string>,
	actorId: string,
	scope: PreparationScope,
) {
	return database.transaction(async (tx) => {
		const resolved = await resolvePreparation(
			tx,
			scope,
			actorId,
			domains,
			config,
		);
		return statusView(
			tx,
			resolved,
			baseView(resolved, config),
			await heads(tx, scope, actorId),
		);
	});
}

export function enqueuePreparation(
	database: Database,
	boss: Pick<PgBoss, "send">,
	config: PreparationConfig,
	domains: ReadonlySet<string>,
	actorId: string,
	scope: PreparationScope,
	command: PreparationCommand,
	options: { correlationId?: string; batchIntent?: string } = {},
) {
	return database.transaction(async (tx) => {
		const resolved = await resolvePreparation(
			tx,
			scope,
			actorId,
			domains,
			config,
		);
		const base = baseView(resolved, config);
		await lockQueue(tx, scope.task);
		const receiptWhere = and(
			eq(preparationReceipt.actorId, actorId),
			eq(preparationReceipt.task, scope.task),
			eq(preparationReceipt.scopeId, scopeId(scope)),
			eq(preparationReceipt.commandId, command.commandId),
		);
		const [receipt] = await tx
			.select({
				request: preparationRequest,
				intent: preparationReceipt.intent,
			})
			.from(preparationReceipt)
			.innerJoin(
				preparationRequest,
				eq(preparationReceipt.requestId, preparationRequest.id),
			)
			.where(
				and(
					receiptWhere,
					sql`${preparationReceipt.acceptedAt} > clock_timestamp() - make_interval(secs => ${preparationRetention})`,
				),
			);
		const intent = `${command.mode}:${options.batchIntent ?? "single"}`;
		if (receipt) {
			if (intent !== receipt.intent)
				throw new InterviewProblem(409, "idempotency_conflict");
			return replay(tx, receipt.request, base, resolved);
		}
		const rows = await heads(tx, scope, actorId);
		if (!base.canGenerate || !resolved.source)
			return statusView(tx, resolved, base, rows);
		const source = resolved.source;
		for (const row of [rows.pending, rows.ready]) {
			if (row && !requestMatches(row, resolved))
				await retirePreparation(tx, eq(preparationRequest.id, row.id), {
					status: "source_changed",
				});
		}
		const pending =
			rows.pending && requestMatches(rows.pending, resolved)
				? rows.pending
				: undefined;
		const ready =
			rows.ready && requestMatches(rows.ready, resolved)
				? rows.ready
				: undefined;
		const previous = ready ? await proposalFor(tx, ready) : undefined;
		let request =
			command.mode === "generate"
				? (pending ?? (previous ? ready : undefined))
				: undefined;

		if (!request) {
			if (pending)
				return {
					...base,
					status: "busy",
					proposal: previous,
				} satisfies PreparationView;
			const [capacity] = await tx
				.select({ used: count() })
				.from(preparationRequest)
				.where(
					and(
						pendingPreparation,
						inArray(
							preparationRequest.task,
							scope.task === "questions"
								? ["questions"]
								: ["profile", "skills"],
						),
					),
				);
			if (capacity.used >= (scope.task === "questions" ? 20 : 40)) {
				return {
					...base,
					status: "busy",
					proposal: previous,
				} satisfies PreparationView;
			}
			if (command.mode === "regenerate") {
				const [recent] = await tx
					.select({ used: count() })
					.from(preparationReceipt)
					.where(
						and(
							eq(preparationReceipt.actorId, actorId),
							like(preparationReceipt.intent, "regenerate:%"),
							gt(
								preparationReceipt.acceptedAt,
								sql`clock_timestamp() - interval '5 minutes'`,
							),
						),
					);
				if (recent.used >= 5)
					return {
						...base,
						status: "rate_limited",
						proposal: previous,
					} satisfies PreparationView;
			}
			[request] = await tx
				.insert(preparationRequest)
				.values({
					task: scope.task,
					scopeId: scopeId(scope),
					driveId: resolved.driveId,
					candidateId: resolved.candidateId,
					roundId: resolved.roundId,
					requesterId: actorId,
					correlationId: options.correlationId,
					fingerprint: source.fingerprint,
					sourceVersions: source.versions,
					model: config.model,
					promptVersion,
					schemaVersion,
					limited: source.limited,
					createdAt: sql`clock_timestamp()`,
				})
				.returning();
			if (
				!(await boss.send(
					requestQueue(scope.task),
					{ requestId: request.id },
					{ id: request.id, db: fromDrizzle(tx, sql) },
				))
			)
				throw new InterviewProblem(503, "unavailable");
		}
		// The key can be reused once its retained receipt expires.
		await tx.delete(preparationReceipt).where(receiptWhere);
		await tx.insert(preparationReceipt).values({
			actorId,
			task: scope.task,
			scopeId: scopeId(scope),
			commandId: command.commandId,
			intent,
			requestId: request.id,
			acceptedAt: sql`clock_timestamp()`,
		});
		return {
			...base,
			status: request.status,
			proposal: previous,
		} satisfies PreparationView;
	});
}

export function scopeFromRequest(row: RequestRow): PreparationScope {
	switch (row.task) {
		case "profile":
			return {
				task: "profile",
				driveId: row.driveId,
				candidateId: row.scopeId,
			};
		case "skills":
			return { task: "skills", driveId: row.driveId };
		case "questions":
			return { task: "questions", roundId: row.scopeId };
	}
}
