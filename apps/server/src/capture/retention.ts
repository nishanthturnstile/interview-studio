import { and, asc, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import {
	interviewArtifactHead,
	interviewArtifactRevision,
	interviewAssessment,
	interviewAssessmentVersion,
	interviewCodeRun,
	interviewConcern,
	interviewRound,
} from "../interviews/schema.ts";
import type { Database } from "../interviews/store.ts";
import { closeTemporaryContent } from "./evidence.ts";
import { stopRoundCapture } from "./fence.ts";
import { approvedEvidence, interviewCaptureContent } from "./schema.ts";

export const assessmentContentExpired = sql<boolean>`(
	${interviewAssessmentVersion.contentExpiredAt} is not null or
	coalesce(${interviewAssessmentVersion.contentExpiresAt} <= clock_timestamp(), false)
)`;

export function assessmentExpiry(now: Date, env = process.env) {
	const days = Number(env.STUDIO_COMPLETED_RETENTION_DAYS);
	return Number.isInteger(days) && days > 0 && days <= 3650
		? new Date(now.getTime() + days * 86400_000)
		: null;
}

export async function sweepCaptureRetention(database: Database) {
	const temporary = await database
		.select({ id: interviewCaptureContent.roundId })
		.from(interviewCaptureContent)
		.where(
			and(
				isNull(interviewCaptureContent.closedAt),
				sql`${interviewCaptureContent.expiresAt} <= clock_timestamp()`,
			),
		)
		.orderBy(asc(interviewCaptureContent.expiresAt))
		.limit(12);
	for (const { id } of temporary)
		await database.transaction(async (tx) => {
			const [round] = await tx
				.select({ id: interviewRound.id })
				.from(interviewRound)
				.where(eq(interviewRound.id, id))
				.for("update", { skipLocked: true });
			if (!round) return;
			const [due] = await tx
				.select({ id: interviewCaptureContent.roundId })
				.from(interviewCaptureContent)
				.where(
					and(
						eq(interviewCaptureContent.roundId, id),
						isNull(interviewCaptureContent.closedAt),
						sql`${interviewCaptureContent.expiresAt} <= clock_timestamp()`,
					),
				);
			if (!due) return;
			await stopRoundCapture(tx, id);
			await closeTemporaryContent(tx, id);
		});

	const completed = await database
		.select({
			id: interviewAssessmentVersion.id,
			round: interviewAssessmentVersion.roundId,
		})
		.from(interviewAssessmentVersion)
		.where(
			and(
				isNull(interviewAssessmentVersion.contentExpiredAt),
				isNotNull(interviewAssessmentVersion.contentExpiresAt),
				assessmentContentExpired,
			),
		)
		.orderBy(asc(interviewAssessmentVersion.contentExpiresAt))
		.limit(12);
	for (const { id, round } of completed)
		await database.transaction(async (tx) => {
			const [locked] = await tx
				.select({ id: interviewRound.id })
				.from(interviewRound)
				.where(eq(interviewRound.id, round))
				.for("update", { skipLocked: true });
			if (!locked) return;
			const deleted = await tx
				.update(interviewAssessmentVersion)
				.set({
					contentExpiredAt: sql`clock_timestamp()`,
					ratings: [],
					rationale: "Scorecard content expired.",
					correctionReason: sql`case when version > 1 then 'Scorecard content expired.' else null end`,
				})
				.where(
					and(
						eq(interviewAssessmentVersion.id, id),
						isNull(interviewAssessmentVersion.contentExpiredAt),
						assessmentContentExpired,
					),
				)
				.returning({ id: interviewAssessmentVersion.id });
			if (!deleted.length) return;
			await tx
				.delete(approvedEvidence)
				.where(
					and(
						eq(approvedEvidence.versionId, id),
						eq(approvedEvidence.roundId, round),
					),
				);
			const retained = await tx
				.select({ id: interviewAssessmentVersion.id })
				.from(interviewAssessmentVersion)
				.where(
					and(
						eq(interviewAssessmentVersion.roundId, round),
						isNull(interviewAssessmentVersion.contentExpiredAt),
						or(
							isNull(interviewAssessmentVersion.contentExpiresAt),
							sql`${interviewAssessmentVersion.contentExpiresAt} > clock_timestamp()`,
						),
					),
				)
				.limit(1);
			if (retained.length) return;
			await tx
				.update(interviewAssessment)
				.set({
					draft: {
						ratings: [],
						decision: null,
						rationale: "",
						questions: [],
						notes: "",
					},
					draftRevision: sql`${interviewAssessment.draftRevision} + 1`,
					draftUpdatedAt: null,
				})
				.where(eq(interviewAssessment.roundId, round));
			await tx
				.delete(interviewConcern)
				.where(eq(interviewConcern.roundId, round));
			await tx
				.delete(interviewCodeRun)
				.where(eq(interviewCodeRun.roundId, round));
			await tx
				.delete(interviewArtifactHead)
				.where(eq(interviewArtifactHead.roundId, round));
			await tx.delete(interviewArtifactRevision).where(
				and(
					eq(interviewArtifactRevision.roundId, round),
					sql`not exists (
			select 1 from ${approvedEvidence} where ${approvedEvidence.artifactId} = ${interviewArtifactRevision.id}
		)`,
				),
			);
		});
}
