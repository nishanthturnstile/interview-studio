import {
	type CaptureSource,
	type CaptureStopReason,
	captureDisclosure,
} from "@studio/contracts";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
	candidateIdentity,
	lockCandidateRound,
	requireCurrentCandidate,
} from "../interviews/candidate-access.ts";
import { InterviewProblem } from "../interviews/problem.ts";
import { interviewRound } from "../interviews/schema.ts";
import {
	type Database,
	hash,
	type InterviewConfig,
	lockCandidacy,
	lockStaff,
	type Transaction,
} from "../interviews/store.ts";
import { requireNoPendingReview } from "../interviews/workflow.ts";
import { staffWorkspaceAccess } from "../interviews/workspace.ts";
import {
	lockStaffSession,
	requireStaffSession,
	type StaffSessionIdentity,
} from "../staff/session-access.ts";
import { isApprovedEmail } from "../staff/settings.ts";
import { invalidateCapture } from "./fence.ts";
import {
	captureConsent,
	captureEpoch,
	captureSegment,
	interviewCaptureContent,
} from "./schema.ts";

export type CaptureActor =
	| { role: "candidate"; tokenHash: string }
	| { role: "panelist"; staff: StaffSessionIdentity };
export type CaptureParticipant = {
	session: string;
	role: CaptureActor["role"];
	shared: boolean;
};

async function authorize(
	tx: Transaction,
	config: InterviewConfig,
	roundId: string,
	actor: CaptureActor,
	write: boolean,
) {
	const unavailable = () => new InterviewProblem(404, "not_found");
	if (actor.role === "candidate") {
		const access = write
			? await lockCandidateRound(tx, roundId, actor.tokenHash)
			: undefined;
		const [round] = access
			? [access.round]
			: await tx
					.select()
					.from(interviewRound)
					.where(eq(interviewRound.id, roundId));
		const [identity] = access
			? [access]
			: await candidateIdentity(tx, roundId, actor.tokenHash);
		if (
			!round ||
			!identity ||
			round.state !== "active" ||
			!identity.session.confirmedAt
		)
			throw unavailable();
		requireCurrentCandidate(config, { round, ...identity });
		if (round.level === "l2") await requireNoPendingReview(tx, round);
		return {
			session: identity.session.id,
			role: actor.role,
			shared: round.meeting.mode === "in_person",
		};
	}
	if (write) {
		const [scope] = await tx
			.select()
			.from(interviewRound)
			.where(eq(interviewRound.id, roundId));
		if (!scope || scope.panelistId !== actor.staff.userId) throw unavailable();
		await lockCandidacy(tx, scope.driveId, scope.candidateId);
		await lockStaff(tx, actor.staff.userId, config.domains);
		await lockStaffSession(tx, actor.staff);
		await tx
			.select({ id: interviewRound.id })
			.from(interviewRound)
			.where(eq(interviewRound.id, roundId))
			.for("update");
		await requireStaffSession(tx, actor.staff);
	}
	const [staff] = await staffWorkspaceAccess(tx, actor.staff, roundId);
	if (
		staff?.state !== "active" ||
		!isApprovedEmail(staff.email, config.domains)
	)
		throw unavailable();
	const [round] = await tx
		.select()
		.from(interviewRound)
		.where(eq(interviewRound.id, roundId));
	if (round?.level === "l2") await requireNoPendingReview(tx, round);
	return {
		session: actor.staff.sessionId,
		role: actor.role,
		shared: staff.meeting.mode === "in_person",
	};
}

const contentOpen = sql`${interviewCaptureContent.closedAt} is null and ${interviewCaptureContent.expiresAt} > clock_timestamp()`;
const cumulativeAudioMs = 60 * 60_000;

export function captureStore(
	database: Database,
	config: InterviewConfig,
	retentionDays = 7,
) {
	return {
		read: (id: string, actor: CaptureActor) =>
			database.transaction((tx) => authorize(tx, config, id, actor, false), {
				isolationLevel: "repeatable read",
				accessMode: "read only",
			}),
		check: (
			id: string,
			epochId: string,
			candidate: CaptureActor,
			panelist: CaptureActor,
		) =>
			database.transaction(
				async (tx) => {
					await authorize(tx, config, id, candidate, false);
					await authorize(tx, config, id, panelist, false);
					const [epoch] = await tx
						.select({ id: captureEpoch.id })
						.from(captureEpoch)
						.innerJoin(
							interviewCaptureContent,
							eq(interviewCaptureContent.roundId, captureEpoch.roundId),
						)
						.where(
							and(
								eq(captureEpoch.id, epochId),
								eq(captureEpoch.roundId, id),
								isNull(captureEpoch.stoppedAt),
								contentOpen,
							),
						);
					if (!epoch) throw new InterviewProblem(409, "invalid_transition");
				},
				{ isolationLevel: "repeatable read", accessMode: "read only" },
			),
		request: (id: string, actor: CaptureActor) =>
			database.transaction(async (tx) => {
				const who = await authorize(tx, config, id, actor, true);
				if (who.role !== "panelist")
					throw new InterviewProblem(403, "forbidden");
				await tx
					.insert(interviewCaptureContent)
					.values({
						roundId: id,
						expiresAt: sql`clock_timestamp() + make_interval(days => ${retentionDays})`,
					})
					.onConflictDoNothing();
				const [content] = await tx
					.select()
					.from(interviewCaptureContent)
					.where(and(eq(interviewCaptureContent.roundId, id), contentOpen));
				if (!content || content.audioMs >= cumulativeAudioMs)
					throw new InterviewProblem(409, "invalid_transition");
				const [epoch] = await tx
					.insert(captureEpoch)
					.values({ roundId: id, mode: who.shared ? "in_person" : "virtual" })
					.onConflictDoNothing()
					.returning();
				if (!epoch) throw new InterviewProblem(409, "invalid_transition");
				return {
					id: epoch.id,
					remainingMs: cumulativeAudioMs - content.audioMs,
				};
			}),
		agree: (id: string, epoch: string, actor: CaptureActor) =>
			database.transaction(async (tx) => {
				const who = await authorize(tx, config, id, actor, true);
				const [current] = await tx
					.select({ id: captureEpoch.id })
					.from(captureEpoch)
					.where(
						and(
							eq(captureEpoch.id, epoch),
							eq(captureEpoch.roundId, id),
							isNull(captureEpoch.stoppedAt),
						),
					);
				if (!current) throw new InterviewProblem(409, "invalid_transition");
				await tx
					.insert(captureConsent)
					.values({
						epochId: epoch,
						role: who.role,
						sessionDigest: hash(who.session),
						disclosure: captureDisclosure,
					})
					.onConflictDoNothing();
			}),
		start: (id: string, epoch: string) =>
			database.transaction(async (tx) => {
				const [round] = await tx
					.select({ startedAt: interviewRound.startedAt })
					.from(interviewRound)
					.where(
						and(eq(interviewRound.id, id), eq(interviewRound.state, "active")),
					)
					.for("update");
				if (!round?.startedAt)
					throw new InterviewProblem(409, "invalid_transition");
				const [content] = await tx
					.select({ id: interviewCaptureContent.roundId })
					.from(interviewCaptureContent)
					.where(and(eq(interviewCaptureContent.roundId, id), contentOpen));
				const consents = await tx
					.select({ role: captureConsent.role })
					.from(captureConsent)
					.where(
						and(
							eq(captureConsent.epochId, epoch),
							eq(captureConsent.disclosure, captureDisclosure),
						),
					);
				if (!content || consents.length !== 2)
					throw new InterviewProblem(409, "invalid_transition");
				const [row] = await tx
					.update(captureEpoch)
					.set({ startedAt: sql`clock_timestamp()` })
					.where(
						and(
							eq(captureEpoch.id, epoch),
							eq(captureEpoch.roundId, id),
							isNull(captureEpoch.stoppedAt),
						),
					)
					.returning({ id: captureEpoch.id });
				if (!row) throw new InterviewProblem(409, "invalid_transition");
				return Math.max(
					0,
					Math.min(2_000_000_000, Date.now() - round.startedAt.getTime()),
				);
			}),
		stop: (
			id: string,
			epoch: string,
			reason: CaptureStopReason,
			audioMs: number,
		) =>
			database.transaction(async (tx) => {
				await tx
					.select({ id: interviewRound.id })
					.from(interviewRound)
					.where(eq(interviewRound.id, id))
					.for("update");
				await invalidateCapture(tx, id, reason, epoch);
				const [accounted] = await tx
					.update(captureEpoch)
					.set({ durationMs: audioMs })
					.where(
						and(
							eq(captureEpoch.id, epoch),
							eq(captureEpoch.roundId, id),
							isNull(captureEpoch.durationMs),
						),
					)
					.returning({ id: captureEpoch.id });
				if (accounted && audioMs) {
					await tx
						.update(interviewCaptureContent)
						.set({
							audioMs: sql`least(${cumulativeAudioMs}, ${interviewCaptureContent.audioMs} + ${audioMs})`,
						})
						.where(eq(interviewCaptureContent.roundId, id));
					const [details] = await tx
						.select({
							mode: captureEpoch.mode,
							since: captureEpoch.startedAt,
							start: interviewRound.startedAt,
						})
						.from(captureEpoch)
						.innerJoin(
							interviewRound,
							eq(interviewRound.id, captureEpoch.roundId),
						)
						.innerJoin(
							interviewCaptureContent,
							eq(interviewCaptureContent.roundId, captureEpoch.roundId),
						)
						.where(and(eq(captureEpoch.id, epoch), contentOpen));
					if (
						reason !== "stopped" &&
						reason !== "closed" &&
						details?.since &&
						details.start
					) {
						const at = Math.max(
							0,
							Math.min(
								2_000_000_000,
								details.since.getTime() - details.start.getTime() + audioMs,
							),
						);
						await tx
							.insert(captureSegment)
							.values({
								roundId: id,
								epochId: epoch,
								source: details.mode === "in_person" ? "shared" : "panelist",
								item: "gap",
								startMs: at,
								endMs: at,
								text: "",
								uncertain: true,
								gap: true,
							})
							.onConflictDoNothing();
					}
				}
			}),
		finalize: (
			id: string,
			epoch: string,
			source: CaptureSource,
			item: string,
			startMs: number,
			endMs: number,
			text: string,
			current: () => boolean,
		) =>
			database.transaction(async (tx) => {
				const [round] = await tx
					.select({ state: interviewRound.state })
					.from(interviewRound)
					.where(eq(interviewRound.id, id))
					.for("update");
				if (!current() || round?.state !== "active") return;
				const [epochRow] = await tx
					.select({ id: captureEpoch.id })
					.from(captureEpoch)
					.where(
						and(
							eq(captureEpoch.id, epoch),
							eq(captureEpoch.roundId, id),
							isNull(captureEpoch.stoppedAt),
						),
					);
				if (!epochRow) return;
				const bytes = Buffer.byteLength(text);
				const [content] = await tx
					.select()
					.from(interviewCaptureContent)
					.where(and(eq(interviewCaptureContent.roundId, id), contentOpen));
				if (!content || !current()) return;
				if (
					content.transcriptBytes + bytes > 1_000_000 ||
					content.segments >= 4000
				)
					return "limit" as const;
				const [segment] = await tx
					.insert(captureSegment)
					.values({
						roundId: id,
						epochId: epoch,
						source,
						item,
						startMs,
						endMs,
						text,
						uncertain: true,
					})
					.onConflictDoNothing()
					.returning();
				if (segment)
					await tx
						.update(interviewCaptureContent)
						.set({
							transcriptBytes: content.transcriptBytes + bytes,
							segments: content.segments + 1,
							revision: content.revision + 1,
						})
						.where(eq(interviewCaptureContent.roundId, id));
				if (segment && !current()) tx.rollback();
				return segment;
			}),
	};
}
export type CaptureStore = ReturnType<typeof captureStore>;

export async function reconcileCaptureEpochs(
	database: Database,
	store: CaptureStore,
) {
	const orphans = isNull(captureEpoch.durationMs);
	const observedDuration = sql<number>`greatest(0, least(${cumulativeAudioMs}, extract(epoch from
		(coalesce(${captureEpoch.stoppedAt}, clock_timestamp()) - ${captureEpoch.startedAt})) * 1000))`;
	for (;;) {
		const epochs = await database
			.select({
				id: captureEpoch.id,
				roundId: captureEpoch.roundId,
				elapsed: sql<number>`case when ${captureEpoch.startedAt} is null then 0 else (${observedDuration})::int end`,
				reason: captureEpoch.stopReason,
			})
			.from(captureEpoch)
			.where(orphans)
			.limit(16);
		if (!epochs.length) return;
		for (const epoch of epochs)
			await store.stop(
				epoch.roundId,
				epoch.id,
				epoch.reason ?? "restart",
				epoch.elapsed,
			);
	}
}
