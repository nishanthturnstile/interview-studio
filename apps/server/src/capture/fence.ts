import type { CaptureStopReason } from "@studio/contracts";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Transaction } from "../interviews/store.ts";
import { captureEpoch, interviewCaptureContent } from "./schema.ts";

const callbacks = new Map<string, (reason: CaptureStopReason) => void>();

export function bindCaptureFence(
	roundId: string,
	stop: (reason: CaptureStopReason) => void,
) {
	callbacks.set(roundId, stop);
	return () => {
		if (callbacks.get(roundId) === stop) callbacks.delete(roundId);
	};
}

export async function invalidateCapture(
	tx: Transaction,
	roundId: string,
	reason: CaptureStopReason,
	epochId?: string,
) {
	await tx
		.update(captureEpoch)
		.set({ stopReason: reason, stoppedAt: sql`clock_timestamp()` })
		.where(
			and(
				eq(captureEpoch.roundId, roundId),
				isNull(captureEpoch.stoppedAt),
				epochId ? eq(captureEpoch.id, epochId) : undefined,
			),
		);
}

export async function stopRoundCapture(
	tx: Transaction,
	roundId: string,
	terminal = false,
) {
	callbacks.get(roundId)?.("closed");
	await invalidateCapture(tx, roundId, "closed");
	if (terminal)
		await tx
			.update(interviewCaptureContent)
			.set({
				expiresAt: sql`least(${interviewCaptureContent.expiresAt}, clock_timestamp() + interval '24 hours')`,
			})
			.where(eq(interviewCaptureContent.roundId, roundId));
}
