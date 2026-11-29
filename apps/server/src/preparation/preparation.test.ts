import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { PreparationCommand } from "@studio/contracts";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { type Job, PgBoss } from "pg-boss";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { changeCandidate, changeSkills } from "../drives/review.ts";
import {
	drive,
	driveCandidate,
	driveDocument,
	driveSkills,
} from "../drives/schema.ts";
import {
	changeAssessment,
	getAssignedAssessment,
} from "../interviews/assessments.ts";
import { fixtureCandidacy } from "../interviews/fixture.ts";
import { bookInterview, changeRound } from "../interviews/scheduling.ts";
import { interviewAssessment, interviewRound } from "../interviews/schema.ts";
import type { InterviewConfig } from "../interviews/store.ts";
import { user } from "../staff/auth-schema.ts";
import { staffGrant } from "../staff/role-schema.ts";
import { grantStaffRole } from "../staff/roles.ts";
import { preparationQueueOptions, preparationQueues } from "./config.ts";
import { syntheticJob, syntheticResume, syntheticSkills } from "./input.ts";
import {
	fakePreparation,
	type PreparationProvider,
	PreparationProviderError,
} from "./provider.ts";
import { enqueuePreparation, readPreparation } from "./requests.ts";
import {
	preparationProposal,
	preparationReceipt,
	preparationRequest,
	preparationRun,
} from "./schema.ts";
import type { PreparationScope } from "./sources.ts";
import {
	processPreparation,
	reconcilePreparation,
	sweepPreparation,
} from "./worker.ts";

const url = process.env.STUDIO_TEST_DATABASE_URL;
const fake = { mode: "fake", model: "fixture-model" } as const;
const synthetic = { mode: "synthetic", model: "gpt-6-luna" } as const;
const disabled = { mode: "disabled", model: "gpt-6-luna" } as const;
const command = (mode: PreparationCommand["mode"] = "generate") => ({
	commandId: randomUUID(),
	mode,
});
const profile = {
	name: { value: "Taylor Example", ref: "r1" },
	email: { value: "taylor@example.invalid", ref: "r1" },
	years: { value: 5, ref: "r1" },
};
const questions = {
	questions: [
		{
			text: "How would you reconcile an inconsistent inventory count?",
			skillRef: "s1",
			evidenceRef: "r1",
		},
		{
			text: "How would you validate an HTTP request?",
			skillRef: null,
			evidenceRef: "j1",
		},
	],
};

describe.skipIf(!url)("preparation on PostgreSQL and pg-boss", () => {
	const name = `slice9_${randomUUID().replaceAll("-", "")}`;
	const admin = new pg.Pool({ connectionString: url });
	const target = new URL(url ?? "postgresql://127.0.0.1/studio");
	target.pathname = `/${name}`;
	const pool = new pg.Pool({ connectionString: target.href });
	const database = drizzle(pool);
	const boss = new PgBoss({
		connectionString: target.href,
		supervise: false,
		schedule: false,
	});
	const otherWorker = new PgBoss({
		connectionString: target.href,
		migrate: false,
		supervise: false,
		schedule: false,
	});
	const staff = {
		hr: randomUUID(),
		panelist: randomUUID(),
		other: randomUUID(),
		director: randomUUID(),
	};
	const domains = new Set(["studio.test"]);
	const interview: InterviewConfig = {
		domains,
		key: "slice9-synthetic-key-for-tests",
		origin: "http://127.0.0.1:3000",
		clock: () => new Date("2026-11-01T03:20:00Z"),
	};
	const shutdown = new AbortController().signal;
	const scope = (driveId: string, candidateId: string) =>
		({ task: "profile", driveId, candidateId }) as const;
	const view = (scope: PreparationScope, actor = staff.hr) =>
		readPreparation(database, fake, domains, actor, scope);
	const enqueue = (
		scope: PreparationScope,
		input = command(),
		actor = staff.hr,
	) => enqueuePreparation(database, boss, fake, domains, actor, scope, input);
	const process = async (job: Job<unknown>, provider: PreparationProvider) =>
		processPreparation(
			database,
			{ ...job, signal: job.signal ?? new AbortController().signal },
			{ config: fake, domains, provider, shutdown, queue: boss },
		);

	async function addDrive(text: string | null = syntheticJob) {
		const id = randomUUID();
		await database.insert(drive).values({
			id,
			clientKey: id,
			createdBy: staff.hr,
			name: "Synthetic drive",
			jdText: text,
		});
		for (const round of ["l1", "l2"] as const)
			await database.insert(driveSkills).values({
				driveId: id,
				round,
				skills: syntheticSkills,
				revision: 1,
				reviewedAt: new Date(),
				reviewedBy: staff.hr,
			});
		return id;
	}
	async function applicant(
		driveId: string,
		state: "draft" | "confirmed" = "draft",
		text = syntheticResume,
	) {
		const id = randomUUID();
		return database.transaction(async (tx) => {
			await fixtureCandidacy(tx, staff.hr, {
				id,
				driveId,
				name: state === "draft" ? "" : "Taylor Example",
				email: `${id}@example.test`,
				state,
			});
			const [row] = await tx
				.select()
				.from(driveCandidate)
				.where(eq(driveCandidate.id, id));
			await tx
				.update(driveDocument)
				.set({ extractedText: text })
				.where(eq(driveDocument.id, row.sourceId));
			return row;
		});
	}
	async function booking(driveId: string, candidateId: string, time = "09:00") {
		return bookInterview(database, interview, staff.hr, {
			commandId: randomUUID(),
			driveId,
			candidateId,
			candidateRevision: 0,
			workflowRevision: 0,
			skillRevision: 1,
			panelistId: staff.panelist,
			level: "l1",
			preferenceRevision: 0,
			slot: { date: "2026-11-01", time, duration: 60 },
			meeting: { mode: "virtual", teamsUrl: null },
		});
	}
	async function fetchJob(queue: string) {
		const [job] = await boss.fetch(queue);
		if (!job) throw new Error("Expected a queued preparation job");
		return job;
	}
	async function run(queue: string, provider: PreparationProvider) {
		const job = await fetchJob(queue);
		await process(job, provider);
		await boss.complete(queue, job.id);
		return job;
	}

	beforeAll(async () => {
		await drizzle(admin).execute(sql`create database ${sql.identifier(name)}`);
		await migrate(database, {
			migrationsFolder: fileURLToPath(
				new URL("../../drizzle", import.meta.url),
			),
		});
		await boss.start();
		for (const queue of Object.values(preparationQueues))
			await boss.createQueue(queue, preparationQueueOptions);
		await otherWorker.start();
		await database.insert(user).values(
			Object.entries(staff).map(([kind, id]) => ({
				id,
				name: kind,
				email: `${id}@studio.test`,
				phone: "+1 202 555 0100",
				emailVerified: true,
			})),
		);
		await database.insert(staffGrant).values([
			{ userId: staff.hr, role: "hr" },
			{ userId: staff.director, role: "director" },
		]);
	});
	afterAll(async () => {
		await otherWorker.stop();
		await boss.stop();
		await pool.end();
		await drizzle(admin).execute(
			sql`drop database if exists ${sql.identifier(name)}`,
		);
		await admin.end();
	});

	it("reuses live receipts, keeps the current proposal during regeneration, and confirms corrected fields", async () => {
		const driveId = await addDrive();
		const candidate = await applicant(driveId);
		const target = scope(driveId, candidate.id);
		const key = command();
		await expect(
			enqueuePreparation(
				database,
				boss,
				disabled,
				domains,
				staff.hr,
				target,
				key,
			),
		).resolves.toMatchObject({ status: "unavailable", reason: "disabled" });
		await expect(view(target, staff.director)).rejects.toMatchObject({
			status: 403,
		});
		await expect(
			enqueuePreparation(
				database,
				{ send: async () => null },
				fake,
				domains,
				staff.hr,
				target,
				key,
			),
		).rejects.toMatchObject({ status: 503 });
		await expect(view(target)).resolves.toMatchObject({ status: "idle" });
		await expect(
			Promise.all([enqueue(target, key), enqueue(target, key)]),
		).resolves.toEqual([
			expect.objectContaining({ status: "queued" }),
			expect.objectContaining({ status: "queued" }),
		]);
		await expect(
			enqueue(target, { ...key, mode: "regenerate" }),
		).rejects.toMatchObject({ body: { error: "idempotency_conflict" } });
		const respond = vi.fn(() => profile);
		const job = await run(preparationQueues.profiles, fakePreparation(respond));
		expect(job.data).toEqual({ requestId: job.id });
		await process({ ...job, retryCount: 1 }, fakePreparation(respond));
		expect(respond).toHaveBeenCalledOnce();
		await expect(enqueue(target, key)).resolves.toMatchObject({
			status: "ready",
			proposal: { values: { years: 5 } },
		});
		await expect(enqueue(target, command("regenerate"))).resolves.toMatchObject(
			{ status: "queued", proposal: { task: "profile" } },
		);
		await run(
			preparationQueues.profiles,
			fakePreparation(() => {
				throw new PreparationProviderError("quota");
			}),
		);
		await expect(view(target)).resolves.toMatchObject({
			status: "failed",
			reason: "quota",
			proposal: { task: "profile" },
		});
		const saved = await changeCandidate(database, driveId, candidate.id, {
			type: "save",
			input: {
				revision: 0,
				name: "Taylor Example-Corrected",
				email: "taylor@example.invalid",
				years: 5,
			},
		});
		await expect(
			changeCandidate(database, driveId, candidate.id, {
				type: "confirm",
				input: { revision: saved.revision },
			}),
		).resolves.toMatchObject({
			name: "Taylor Example-Corrected",
			reviewState: "confirmed",
		});
		const replay = await enqueue(target, key);
		expect(replay.status).toBe("retired");
		expect(replay.proposal).toBeUndefined();
		const runs = await database
			.select()
			.from(preparationRun)
			.where(eq(preparationRun.requestId, job.id));
		expect(JSON.stringify(runs)).not.toMatch(
			/Taylor|example\.invalid|inventory/,
		);
	});

	it("uses the saved JD including an empty edit, validates both sets, and freezes booked criteria", async () => {
		const driveId = await addDrive("");
		const target = { task: "skills", driveId } as const;
		const file = await applicant(driveId);
		await database
			.update(driveDocument)
			.set({ kind: "job_description", extractedText: syntheticJob })
			.where(eq(driveDocument.id, file.sourceId));
		await database
			.update(drive)
			.set({ activeJdId: file.sourceId })
			.where(eq(drive.id, driveId));
		await expect(view(target)).resolves.toMatchObject({
			status: "unavailable",
			reason: "source_missing",
		});
		await database
			.update(drive)
			.set({ jdText: null })
			.where(eq(drive.id, driveId));
		const candidate = await applicant(driveId, "confirmed");
		const booked = await booking(driveId, candidate.id);
		await expect(enqueue(target)).resolves.toMatchObject({ status: "queued" });
		await run(
			preparationQueues.profiles,
			fakePreparation((data) => {
				expect(data).toEqual({
					task: "skills",
					job: [{ ref: "j1", text: syntheticJob }],
				});
				return {
					l1: [{ name: "HTTP fundamentals", ref: "j1" }],
					l2: [{ name: "Production incident response", ref: "j1" }],
				};
			}),
		);
		const { proposal } = await view(target);
		expect(proposal).toMatchObject({
			l1: [{ name: "HTTP fundamentals" }],
			l2: [{ name: "Production incident response" }],
		});
		if (proposal?.task !== "skills") throw new Error("Missing skills proposal");
		for (const level of ["l1", "l2"] as const) {
			const changed = await changeSkills(database, driveId, level, {
				type: "save",
				input: {
					revision: 1,
					skills: proposal[level].map(({ name }) => ({ name })),
				},
			});
			await changeSkills(database, driveId, level, {
				type: "review",
				input: { revision: changed.revision },
				reviewerId: staff.hr,
			});
		}
		const assessment = await getAssignedAssessment(
			database,
			interview,
			staff.panelist,
			booked.id,
		);
		expect(assessment.criteria?.skills).toEqual(syntheticSkills);
	});

	it("checks assignment before publishing and keeps saved scheduled questions across reassignment", async () => {
		const driveId = await addDrive();
		const candidate = await applicant(driveId, "confirmed");
		const booked = await booking(driveId, candidate.id, "11:00");
		const target = { task: "questions", roundId: booked.id } as const;
		await expect(view(target, staff.other)).rejects.toMatchObject({
			status: 404,
		});
		await expect(
			enqueue(target, command(), staff.panelist),
		).resolves.toMatchObject({ status: "queued" });
		await run(
			preparationQueues.questions,
			fakePreparation((data) => {
				expect(JSON.stringify(data)).not.toMatch(
					/Taylor Example|taylor@example\.invalid/,
				);
				expect(data).toMatchObject({
					task: "questions",
					level: "l1",
					skills: [{ ref: "s1", name: "SQL fundamentals" }],
				});
				return questions;
			}),
		);
		const ready = await view(target, staff.panelist);
		if (ready.proposal?.task !== "questions")
			throw new Error("Missing questions");
		const [suggestion] = ready.proposal.questions;
		const saved = {
			id: suggestion.id,
			text: "How would you test inventory reconciliation?",
		};
		const notes = "Previous private notes";
		await database
			.update(interviewAssessment)
			.set({
				draft: {
					notes,
					questions: [],
					ratings: [],
					decision: null,
					rationale: "",
				},
			})
			.where(eq(interviewAssessment.roundId, booked.id));
		const input = {
			action: "scheduled_questions",
			commandId: randomUUID(),
			draftRevision: 0,
			questions: [saved],
		} as const;
		await changeAssessment(database, interview, staff.panelist, booked.id, {
			...input,
			questions: [saved],
		});
		await changeAssessment(database, interview, staff.panelist, booked.id, {
			...input,
			questions: [saved],
		});
		await expect(
			changeAssessment(database, interview, staff.panelist, booked.id, {
				...input,
				commandId: randomUUID(),
				questions: [],
			}),
		).rejects.toMatchObject({ body: { error: "draft_changed" } });

		const replacement = command("regenerate");
		await enqueue(target, replacement, staff.panelist);
		const job = await fetchJob(preparationQueues.questions);
		await process(
			job,
			fakePreparation(async () => {
				for (const [revision, panelistId] of [
					staff.other,
					staff.panelist,
				].entries())
					await changeRound(database, interview, staff.hr, "hr", booked.id, {
						action: "reassign",
						commandId: randomUUID(),
						revision,
						panelistId,
					});
				return questions;
			}),
		);
		await boss.complete(job.name, job.id);
		const replay = await enqueue(target, replacement, staff.panelist);
		expect(replay.status).toBe("retired");
		expect(replay.proposal).toBeUndefined();
		const persisted = await getAssignedAssessment(
			database,
			interview,
			staff.panelist,
			booked.id,
		);
		expect(persisted.draft).toMatchObject({
			revision: 1,
			content: { notes, questions: [saved] },
		});
		await database
			.update(interviewRound)
			.set({ state: "active" })
			.where(eq(interviewRound.id, booked.id));
		await expect(
			changeAssessment(database, interview, staff.panelist, booked.id, {
				action: "scheduled_questions",
				commandId: randomUUID(),
				draftRevision: 1,
				questions: [],
			}),
		).rejects.toMatchObject({ body: { error: "invalid_transition" } });
		await enqueue(target, command(), staff.panelist);
		await grantStaffRole(
			database,
			domains,
			staff.director,
			staff.panelist,
			"hr",
		);
		await database
			.delete(staffGrant)
			.where(eq(staffGrant.userId, staff.panelist));
		await run(
			preparationQueues.questions,
			fakePreparation(() => {
				throw new Error("This job was retired");
			}),
		);
		await expect(view(target, staff.panelist)).resolves.toMatchObject({
			status: "retired",
		});
	});

	it("rejects changed sources and missing synthetic provenance and expires content and receipts", async () => {
		const driveId = await addDrive();
		const candidate = await applicant(driveId);
		const other = await applicant(
			driveId,
			"draft",
			`${syntheticResume}\nUnapproved extra source.`,
		);
		await expect(
			enqueuePreparation(
				database,
				boss,
				synthetic,
				domains,
				staff.hr,
				scope(driveId, other.id),
				command(),
			),
		).resolves.toMatchObject({
			reason: "synthetic_only",
			status: "unavailable",
		});
		const target = scope(driveId, candidate.id);
		const key = command();
		await enqueue(target, key);
		await run(
			preparationQueues.profiles,
			fakePreparation(async () => {
				await database
					.update(driveDocument)
					.set({ generation: 2 })
					.where(eq(driveDocument.id, candidate.sourceId));
				return profile;
			}),
		);
		await expect(enqueue(target, key)).resolves.toMatchObject({
			status: "source_changed",
		});
		await enqueue(target);
		const expired = await run(
			preparationQueues.profiles,
			fakePreparation(() => profile),
		);
		const old = new Date(Date.now() - 15 * 86400 * 1000);
		await database
			.update(preparationProposal)
			.set({ createdAt: old })
			.where(eq(preparationProposal.requestId, expired.id));
		await database
			.update(preparationReceipt)
			.set({ acceptedAt: old })
			.where(
				and(
					eq(preparationReceipt.scopeId, candidate.id),
					eq(preparationReceipt.commandId, key.commandId),
				),
			);
		await sweepPreparation(database);
		const reused = await enqueue(target, key);
		expect(reused.status).toBe("queued");
		const missing = await fetchJob(preparationQueues.profiles);
		await boss.cancel(missing.name, missing.id);
		await database
			.update(preparationRequest)
			.set({ createdAt: old })
			.where(eq(preparationRequest.id, missing.id));
		await reconcilePreparation(database, {
			queue: boss,
			config: fake,
			provider: fakePreparation(() => profile),
			domains,
			shutdown,
		});
		await expect(enqueue(target, key)).resolves.toMatchObject({
			status: "unavailable",
			reason: "interrupted",
		});
	});

	it("drops a provider result after the queue cancels its attempt", async () => {
		const driveId = await addDrive();
		const candidate = await applicant(driveId);
		const target = scope(driveId, candidate.id);
		await enqueue(target);
		const job = await fetchJob(preparationQueues.profiles);
		await process(
			job,
			fakePreparation(async () => {
				await otherWorker.cancel(job.name, job.id);
				return profile;
			}),
		);
		const status = await view(target);
		expect(status).toMatchObject({
			status: "unavailable",
			reason: "interrupted",
		});
		expect(status.proposal).toBeUndefined();
	});

	it("retries an interrupted provider call with a new claim and acknowledges after publication", async () => {
		const driveId = await addDrive();
		const candidate = await applicant(driveId);
		const target = scope(driveId, candidate.id);
		await enqueue(target);
		const first = await fetchJob(preparationQueues.profiles);
		const temporary = fakePreparation(() => {
			throw new PreparationProviderError("timeout", true);
		});
		await expect(process(first, temporary)).rejects.toThrow(
			"Retryable preparation failure",
		);
		await expect(view(target)).resolves.toMatchObject({ status: "queued" });
		await boss.fail(first.name, first);
		let retry: Job<unknown> | undefined;
		await expect
			.poll(
				async () => {
					[retry] = await boss.fetch(first.name);
					return retry?.retryCount;
				},
				{ timeout: 6000 },
			)
			.toBe(1);
		if (!retry) throw new Error("Expected the retry to be fetched");
		const answer = vi.fn(() => profile);
		await process(retry, fakePreparation(answer));
		await process(retry, fakePreparation(answer));
		await boss.complete(retry.name, retry);
		expect(answer).toHaveBeenCalledOnce();
		const runs = await database
			.select()
			.from(preparationRun)
			.where(eq(preparationRun.requestId, first.id))
			.orderBy(preparationRun.retry);
		expect(runs).toMatchObject([
			{ retry: 0, status: "failed", reason: "timeout" },
			{ retry: 1, status: "ready" },
		]);
		expect(runs[0].id).not.toBe(runs[1].id);
	}, 10000);

	it("serializes intake capacity and gives questions their own global active slot", async () => {
		const driveId = await addDrive();
		const candidates = await Promise.all(
			Array.from({ length: 42 }, () => applicant(driveId)),
		);
		const receipts = await Promise.all(
			candidates.map(({ id }) => enqueue(scope(driveId, id))),
		);
		expect(receipts.filter(({ status }) => status === "queued")).toHaveLength(
			40,
		);
		expect(receipts.filter(({ status }) => status === "busy")).toHaveLength(2);
		const intake = await fetchJob(preparationQueues.profiles);
		expect(await otherWorker.fetch(preparationQueues.profiles)).toHaveLength(0);

		for (const time of ["13:00", "15:00"]) {
			const candidate = await applicant(driveId, "confirmed");
			const booked = await booking(driveId, candidate.id, time);
			await expect(
				enqueue(
					{ task: "questions", roundId: booked.id },
					command(),
					staff.panelist,
				),
			).resolves.toMatchObject({ status: "queued" });
		}
		const question = await fetchJob(preparationQueues.questions);
		expect(await otherWorker.fetch(preparationQueues.questions)).toHaveLength(
			0,
		);
		await process(
			question,
			fakePreparation(() => questions),
		);
		await boss.complete(question.name, question.id);
		expect(await otherWorker.fetch(preparationQueues.questions)).toHaveLength(
			1,
		);
		await boss.complete(intake.name, intake.id);
	}, 15000);
});
