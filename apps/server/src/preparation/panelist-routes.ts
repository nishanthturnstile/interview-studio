import {
	interviewResultSchema,
	preparationCommandSchema,
	type StaffIdentity,
	scheduledQuestionsSchema,
} from "@studio/contracts";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { PgBoss } from "pg-boss";
import { changeAssessment } from "../interviews/assessments.ts";
import { readBody, uuidParam } from "../interviews/http.ts";
import type { Database, InterviewConfig } from "../interviews/store.ts";
import { type PreparationConfig, preparationConfig } from "./config.ts";
import { enqueuePreparation, readPreparation } from "./requests.ts";

export function panelistPreparationRoutes(
	database: Database,
	boss: PgBoss,
	interview: InterviewConfig,
	config: PreparationConfig = preparationConfig(),
) {
	const app = new Hono<{ Variables: { staff: StaffIdentity } }>();
	const path = "/my-interviews/:id/preparation";
	app.get(path, async (c) =>
		c.json(
			await readPreparation(
				database,
				config,
				interview.domains,
				c.get("staff").id,
				{ task: "questions", roundId: uuidParam(c.req.param("id")) },
			),
		),
	);
	app.post(path, bodyLimit({ maxSize: 4096 }), async (c) =>
		c.json(
			await enqueuePreparation(
				database,
				boss,
				config,
				interview.domains,
				c.get("staff").id,
				{ task: "questions", roundId: uuidParam(c.req.param("id")) },
				await readBody(c, preparationCommandSchema),
				{ correlationId: c.res.headers.get("X-Request-Id") ?? undefined },
			),
		),
	);
	app.patch(
		`${path}/questions`,
		bodyLimit({ maxSize: 50 * (1000 * 6 + 64) + 1024 }),
		async (c) =>
			c.json(
				interviewResultSchema.parse(
					await changeAssessment(
						database,
						interview,
						c.get("staff").id,
						uuidParam(c.req.param("id")),
						{
							action: "scheduled_questions",
							...(await readBody(c, scheduledQuestionsSchema)),
						},
					),
				),
			),
	);
	return app;
}
