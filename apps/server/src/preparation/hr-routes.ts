import type { StaffIdentity } from "@studio/contracts";
import {
	preparationBatchSchema,
	preparationCommandSchema,
	preparationLookupSchema,
} from "@studio/contracts";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { PgBoss } from "pg-boss";
import { readBody, uuidParam } from "../interviews/http.ts";
import { InterviewProblem } from "../interviews/problem.ts";
import { type Database, hash } from "../interviews/store.ts";
import { type PreparationConfig, preparationConfig } from "./config.ts";
import { enqueuePreparation, readPreparation } from "./requests.ts";

export function hrPreparationRoutes(
	database: Database,
	boss: PgBoss,
	domains: ReadonlySet<string>,
	config: PreparationConfig = preparationConfig(),
) {
	const app = new Hono<{ Variables: { staff: StaffIdentity } }>();
	const smallBody = bodyLimit({ maxSize: 4096 });
	const profile = "/:driveId/candidates/:candidateId/preparation";
	const skills = "/:driveId/preparation/skills";
	for (const [path, task] of [
		[profile, "profile"],
		[skills, "skills"],
	] as const) {
		app.get(path, async (c) => {
			const driveId = uuidParam(c.req.param("driveId"));
			const scope =
				task === "profile"
					? {
							task,
							driveId,
							candidateId: uuidParam(c.req.param("candidateId") ?? ""),
						}
					: { task, driveId };
			return c.json(
				await readPreparation(
					database,
					config,
					domains,
					c.get("staff").id,
					scope,
				),
			);
		});
		app.post(path, smallBody, async (c) => {
			const driveId = uuidParam(c.req.param("driveId"));
			const scope =
				task === "profile"
					? {
							task,
							driveId,
							candidateId: uuidParam(c.req.param("candidateId") ?? ""),
						}
					: { task, driveId };
			return c.json(
				await enqueuePreparation(
					database,
					boss,
					config,
					domains,
					c.get("staff").id,
					scope,
					await readBody(c, preparationCommandSchema),
					{ correlationId: c.res.headers.get("X-Request-Id") ?? undefined },
				),
			);
		});
	}

	const profiles = "/:driveId/preparation/profiles";
	app.get(profiles, async (c) => {
		const driveId = uuidParam(c.req.param("driveId"));
		const parsed = preparationLookupSchema.safeParse({
			candidateIds: c.req.query("ids")?.split(","),
		});
		if (!parsed.success) throw new InterviewProblem(400, "invalid_input");
		const results = [];
		for (const candidateId of new Set(parsed.data.candidateIds)) {
			try {
				const { status, canGenerate, reason } = await readPreparation(
					database,
					config,
					domains,
					c.get("staff").id,
					{ task: "profile", driveId, candidateId },
				);
				results.push({ candidateId, status, canGenerate, reason });
			} catch (error) {
				if (!(error instanceof InterviewProblem) || error.status !== 404)
					throw error;
				results.push({
					candidateId,
					status: "unavailable",
					canGenerate: false,
					reason: "source_missing",
				});
			}
		}
		return c.json(results);
	});
	app.post(profiles, smallBody, async (c) => {
		const driveId = uuidParam(c.req.param("driveId"));
		const input = await readBody(c, preparationBatchSchema);
		const batchIntent = hash(JSON.stringify(input.candidateIds.toSorted()));
		const correlationId = c.res.headers.get("X-Request-Id") ?? undefined;
		const results = [];
		for (const candidateId of input.candidateIds) {
			try {
				const { status, canGenerate, reason } = await enqueuePreparation(
					database,
					boss,
					config,
					domains,
					c.get("staff").id,
					{ task: "profile", driveId, candidateId },
					input,
					{ batchIntent, correlationId },
				);
				results.push({ candidateId, status, canGenerate, reason });
			} catch (error) {
				if (!(error instanceof InterviewProblem)) throw error;
				if (error.status === 404) {
					results.push({
						candidateId,
						status: "unavailable",
						canGenerate: false,
						reason: "source_missing",
					});
				} else if (error.status === 503) {
					results.push({
						candidateId,
						status: "busy",
						canGenerate: true,
						reason: "temporary",
					});
				} else throw error;
			}
		}
		return c.json(results);
	});
	return app;
}
