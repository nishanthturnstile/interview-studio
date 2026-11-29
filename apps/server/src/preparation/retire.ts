import type { PreparationFailure } from "@studio/contracts";
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { Transaction } from "../interviews/store.ts";
import {
	preparationProposal,
	preparationRequest,
	preparationRun,
} from "./schema.ts";

export const pendingPreparation = sql`${preparationRequest.status} in ('queued', 'generating')`;

export async function retirePreparation(
	tx: Transaction,
	where: SQL | undefined,
	{
		status = "retired",
		reason,
		preserveReady = false,
	}: {
		status?: "retired" | "source_changed" | "unavailable";
		reason?: PreparationFailure;
		preserveReady?: boolean;
	} = {},
) {
	if (!where) throw new Error("Preparation retirement requires a scope");
	const rows = await tx
		.update(preparationRequest)
		.set({
			status,
			reason: reason ?? null,
			claim: null,
			finishedAt: sql`coalesce(${preparationRequest.finishedAt}, clock_timestamp())`,
		})
		.where(
			and(
				where,
				preserveReady
					? pendingPreparation
					: inArray(preparationRequest.status, [
							"queued",
							"generating",
							"ready",
						]),
			),
		)
		.returning({ id: preparationRequest.id });
	if (!rows.length) return;
	const ids = rows.map(({ id }) => id);
	await tx
		.delete(preparationProposal)
		.where(inArray(preparationProposal.requestId, ids));
	await tx
		.update(preparationRun)
		.set({ status, reason: reason ?? null })
		.where(
			and(
				inArray(preparationRun.requestId, ids),
				eq(preparationRun.status, "generating"),
			),
		);
}

export function retireRoundPreparation(
	tx: Transaction,
	roundId: string,
	preserveReady = false,
) {
	return retirePreparation(tx, eq(preparationRequest.roundId, roundId), {
		preserveReady,
		reason: preserveReady ? "round_closed" : undefined,
	});
}

export function retireJobDescriptionPreparation(
	tx: Transaction,
	driveId: string,
) {
	return retirePreparation(
		tx,
		and(
			eq(preparationRequest.driveId, driveId),
			inArray(preparationRequest.task, ["skills", "questions"]),
		),
		{
			status: "source_changed",
		},
	);
}
