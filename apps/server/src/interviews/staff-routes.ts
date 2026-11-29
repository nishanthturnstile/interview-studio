import {
	acknowledgeFeedbackReviewSchema,
	artifactSnapshotSchema,
	assessmentVersionDetailSchema,
	assessmentVersionListSchema,
	assessmentViewSchema,
	assignedInterviewSchema,
	assignedInterviewsSchema,
	assistanceRequestSchema,
	assistanceReviewSchema,
	bookInterviewSchema,
	canManageInterviews,
	canViewAssignedInterviews,
	codeRunOutputSchema,
	concernEntrySchema,
	concernViewSchema,
	correctAssessmentSchema,
	directorReportQuerySchema,
	eligibleInterviewCandidateSchema,
	evidenceCommandSchema,
	evidenceViewSchema,
	feedbackReviewDetailSchema,
	feedbackReviewListSchema,
	hrAssessmentSchema,
	hrInterviewSchema,
	initializeAssessmentSchema,
	interviewCommandSchema,
	interviewInvitationSchema,
	interviewListQuerySchema,
	interviewPageNumberSchema,
	interviewPanelistsSchema,
	interviewPreferencesSchema,
	interviewResultSchema,
	interviewSlotPreviewSchema,
	interviewSlotSchema,
	interviewWorkspaceQuerySchema,
	panelistDashboardSchema,
	panelistRoundGroupSchema,
	resolveFeedbackReviewSchema,
	type StaffIdentity,
	saveAssessmentDraftSchema,
	saveConcernSchema,
	submitAssessmentSchema,
	withdrawCandidacySchema,
	workspaceBindingHeader,
	workspaceDescriptorSchema,
} from "@studio/contracts";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { PgBoss } from "pg-boss";
import { z } from "zod";
import {
	readAssistance,
	requestAssistance,
	reviewAssistance,
} from "../capture/assistance.ts";
import {
	changeEvidence,
	previewEvidenceArtifact,
	readEvidence,
} from "../capture/evidence.ts";
import type { CaptureHttp } from "../capture/http.ts";
import { logger } from "../logger.ts";
import { panelistPreparationRoutes } from "../preparation/panelist-routes.ts";
import type { StaffSessionIdentity } from "../staff/session-access.ts";
import {
	changeAssessment,
	correctAssessment,
	getAssessmentVersion,
	getAssignedAssessment,
	getCitedArtifact,
	getHrAssessment,
	listAssessmentVersions,
} from "./assessments.ts";
import { readConcerns, saveConcern } from "./concerns.ts";
import {
	listDirectorScorecards,
	readDirectorReport,
} from "./director-report.ts";
import {
	changeFeedbackReview,
	getFeedbackReview,
	listFeedbackReviews,
} from "./feedback-reviews.ts";
import { artifactKind, readBody, uuidParam } from "./http.ts";
import { InterviewProblem } from "./problem.ts";
import {
	findPanelists,
	getAssignedRound,
	getBookingEligibility,
	getHrRound,
	getPanelistDashboard,
	listAssignedRounds,
	listInterviews,
	listInterviewTimeline,
	listInterviewWorkspace,
	readHrInterviewDashboard,
	resolveStaffInvite,
} from "./queries.ts";
import {
	bookInterview,
	changeRound,
	copyInvitation,
	withdrawCandidacy,
} from "./scheduling.ts";
import {
	currentTime,
	type Database,
	type InterviewConfig,
	readPreferences,
	savePreferences,
} from "./store.ts";
import { resolveSlot } from "./time.ts";
import { readStaffWorkspace } from "./workspace.ts";

import type { WorkspaceLive } from "./workspace-live.ts";

const slotQuery = interviewSlotSchema.extend({
	timeZone: z.string().max(100),
	duration: z.coerce.number().int().min(5).max(480),
});
const smallBody = bodyLimit({ maxSize: 4_096 });
const assessmentBody = bodyLimit({
	// Each supplementary Unicode code point can take 12 bytes when JSON-escaped.
	maxSize: 1024 * 1024,
	onError: (c) => c.json({ error: "invalid_input" }, 413),
});

function pageNumber(value: string | undefined) {
	const page = interviewPageNumberSchema.default(1).safeParse(value);
	if (!page.success) throw new InterviewProblem(400, "invalid_input");
	return page.data;
}

export function interviewStaffRoutes(
	database: Database,
	config: InterviewConfig,
	transport?: {
		live: WorkspaceLive;
		trustedOrigins: readonly string[];
		boss?: PgBoss;
		capture?: CaptureHttp;
	},
) {
	const app = new Hono<{
		Variables: { staff: StaffIdentity; staffSession: StaffSessionIdentity };
	}>();
	app.use("/reports/*", async (c, next) => {
		if (c.get("staff").role !== "director")
			throw new InterviewProblem(403, "forbidden");
		await next();
	});
	for (const [path, allowed] of [
		["/interviews/*", canManageInterviews],
		["/settings/interviews/*", canManageInterviews],
		["/my-interviews/*", canViewAssignedInterviews],
	] as const) {
		app.use(path, async (c, next) => {
			if (!allowed(c.get("staff").role))
				throw new InterviewProblem(403, "forbidden");
			await next();
		});
	}

	if (transport?.boss)
		app.route("/", panelistPreparationRoutes(database, transport.boss, config));

	app.get("/my-interviews/:id/assistance", async (c) =>
		c.json(
			await readAssistance(
				database,
				config,
				c.get("staffSession"),
				uuidParam(c.req.param("id")),
			),
		),
	);
	app.post("/my-interviews/:id/assistance", smallBody, async (c) => {
		if (!transport?.boss) throw new InterviewProblem(503, "unavailable");
		return c.json(
			await requestAssistance(
				database,
				transport.boss,
				config,
				c.get("staffSession"),
				uuidParam(c.req.param("id")),
				await readBody(c, assistanceRequestSchema),
			),
			202,
		);
	});
	app.post("/my-interviews/:id/assistance/review", smallBody, async (c) =>
		c.json(
			await reviewAssistance(
				database,
				config,
				c.get("staffSession"),
				uuidParam(c.req.param("id")),
				await readBody(c, assistanceReviewSchema),
			),
		),
	);

	const capture = transport?.capture;
	if (capture) {
		app.get("/my-interviews/:id/capture", async (c) =>
			c.json(
				await capture.status(uuidParam(c.req.param("id")), {
					role: "panelist",
					staff: c.get("staffSession"),
				}),
			),
		);
		app.get("/my-interviews/:id/capture/live", (c, next) =>
			capture.open(c, next, uuidParam(c.req.param("id")), {
				role: "panelist",
				staff: c.get("staffSession"),
			}),
		);
		app.post("/my-interviews/:id/capture/stop", smallBody, (c) =>
			capture.stop(c, uuidParam(c.req.param("id")), {
				role: "panelist",
				staff: c.get("staffSession"),
			}),
		);
	}
	app.get("/my-interviews/:id/evidence", async (c) => {
		const after = c.req.query("after");
		return c.json(
			evidenceViewSchema.parse(
				await readEvidence(
					database,
					config,
					c.get("staffSession"),
					uuidParam(c.req.param("id")),
					after === undefined ? undefined : uuidParam(after),
				),
			),
		);
	});
	app.get(
		"/my-interviews/:id/evidence/artifacts/:kind/:revisionId",
		async (c) => {
			const kind = artifactKind(c.req.param("kind"));
			const artifact = await previewEvidenceArtifact(
				database,
				config,
				c.get("staffSession"),
				uuidParam(c.req.param("id")),
				kind,
				uuidParam(c.req.param("revisionId")),
			);
			return c.json({
				kind: artifact.kind,
				...artifactSnapshotSchema(artifact.kind).parse(artifact),
			});
		},
	);

	app.post(
		"/my-interviews/:id/evidence",
		bodyLimit({ maxSize: 20_000 }),
		async (c) =>
			c.json(
				await changeEvidence(
					database,
					config,
					c.get("staffSession"),
					uuidParam(c.req.param("id")),
					await readBody(c, evidenceCommandSchema),
				),
			),
	);
	for (const [path, role] of [
		["/reports/interviews/rounds/:id/versions", "director"],
		["/interviews/:id/assessment/versions", "hr"],
		["/my-interviews/:id/assessment/versions", "panelist"],
	] as const) {
		app.get(`${path}/:versionId/evidence/:evidenceId`, async (c) => {
			const artifact = await getCitedArtifact(
				database,
				config,
				c.get("staff").id,
				role,
				uuidParam(c.req.param("id")),
				uuidParam(c.req.param("versionId")),
				uuidParam(c.req.param("evidenceId")),
			);
			return c.json({
				kind: artifact.kind,
				...artifactSnapshotSchema(artifact.kind).parse(artifact),
			});
		});
	}
	app.get("/reports/interviews", async (c) => {
		const query = directorReportQuerySchema.safeParse(c.req.query());
		if (!query.success) throw new InterviewProblem(400, "invalid_input");
		return c.json(await readDirectorReport(database, query.data));
	});
	app.get(
		"/reports/interviews/candidacies/:driveId/:candidateId/scorecards",
		async (c) =>
			c.json(
				await listDirectorScorecards(
					database,
					{
						driveId: uuidParam(c.req.param("driveId")),
						candidateId: uuidParam(c.req.param("candidateId")),
					},
					pageNumber(c.req.query("page")),
				),
			),
	);
	app.get("/reports/interviews/rounds/:roundId/versions", async (c) =>
		c.json(
			assessmentVersionListSchema.parse(
				await listAssessmentVersions(
					database,
					config,
					c.get("staff").id,
					"director",
					uuidParam(c.req.param("roundId")),
					pageNumber(c.req.query("page")),
				),
			),
		),
	);
	app.get(
		"/reports/interviews/rounds/:roundId/versions/:versionId",
		async (c) =>
			c.json(
				assessmentVersionDetailSchema.parse(
					await getAssessmentVersion(
						database,
						config,
						c.get("staff").id,
						"director",
						uuidParam(c.req.param("roundId")),
						uuidParam(c.req.param("versionId")),
					),
				),
			),
	);

	app.get("/settings/interviews/slot", (c) => {
		const query = slotQuery.safeParse(c.req.query());
		if (!query.success) throw new InterviewProblem(422, "invalid_slot");
		const slot = resolveSlot(query.data, query.data.timeZone);
		return c.json(
			interviewSlotPreviewSchema.parse({
				start: slot.start.toISOString(),
				end: slot.end.toISOString(),
				offsets: slot.offsets,
			}),
		);
	});
	app.get("/settings/interviews", async (c) =>
		c.json(
			interviewPreferencesSchema.parse(
				await readPreferences(database, c.get("staff").id),
			),
		),
	);
	app.patch("/settings/interviews", smallBody, async (c) =>
		c.json(
			interviewPreferencesSchema.parse(
				await savePreferences(
					database,
					config,
					c.get("staff").id,
					await readBody(c, interviewPreferencesSchema),
				),
			),
		),
	);

	app.get("/interviews", async (c) => {
		const query = interviewListQuerySchema.safeParse(c.req.query());
		if (!query.success) throw new InterviewProblem(400, "invalid_input");
		return c.json(
			await listInterviews(
				database,
				query.data,
				currentTime(config),
				config.domains,
			),
		);
	});
	app.get("/interviews/panelists", async (c) => {
		const search = c.req.query("search")?.trim() ?? "";
		if (search.length > 120) throw new InterviewProblem(400, "invalid_input");
		return c.json(
			interviewPanelistsSchema.parse(
				await findPanelists(database, config.domains, search),
			),
		);
	});
	app.get("/interviews/workspace", async (c) => {
		const query = interviewWorkspaceQuerySchema.safeParse(c.req.query());
		if (!query.success) throw new InterviewProblem(400, "invalid_input");
		return c.json(
			await listInterviewWorkspace(
				database,
				query.data,
				currentTime(config),
				config.domains,
			),
		);
	});
	app.get("/interviews/dashboard", async (c) =>
		c.json(
			await readHrInterviewDashboard(
				database,
				currentTime(config),
				config.domains,
			),
		),
	);
	app.get("/interviews/candidacies/:driveId/:candidateId/timeline", async (c) =>
		c.json(
			await listInterviewTimeline(
				database,
				{
					driveId: uuidParam(c.req.param("driveId")),
					candidateId: uuidParam(c.req.param("candidateId")),
				},
				pageNumber(c.req.query("page")),
				currentTime(config),
				config.domains,
			),
		),
	);
	app.post("/interviews", smallBody, async (c) => {
		const input = await readBody(c, bookInterviewSchema);
		const result = await bookInterview(
			database,
			config,
			c.get("staff").id,
			input,
		);
		logger.info({ stage: "interview_booked" }, "Interview scheduling");
		return c.json(interviewResultSchema.parse(result));
	});
	app.get(
		"/interviews/candidacies/:driveId/:candidateId/eligibility",
		async (c) =>
			c.json(
				eligibleInterviewCandidateSchema.parse(
					await getBookingEligibility(database, {
						driveId: uuidParam(c.req.param("driveId")),
						candidateId: uuidParam(c.req.param("candidateId")),
					}),
				),
			),
	);
	app.post(
		"/interviews/candidacies/:driveId/:candidateId/withdraw",
		smallBody,
		async (c) => {
			const scope = {
				driveId: uuidParam(c.req.param("driveId")),
				candidateId: uuidParam(c.req.param("candidateId")),
			};
			return c.json(
				interviewResultSchema.parse(
					await withdrawCandidacy(
						database,
						config,
						c.get("staff").id,
						scope,
						await readBody(c, withdrawCandidacySchema),
					),
				),
			);
		},
	);
	app.get("/interviews/reviews", async (c) =>
		c.json(
			feedbackReviewListSchema.parse(
				await listFeedbackReviews(
					database,
					config,
					c.get("staff").id,
					pageNumber(c.req.query("page")),
					c.req.query("kind") === "updates",
				),
			),
		),
	);
	app.get("/interviews/reviews/:reviewId", async (c) =>
		c.json(
			feedbackReviewDetailSchema.parse(
				await getFeedbackReview(
					database,
					config,
					c.get("staff").id,
					uuidParam(c.req.param("reviewId")),
				),
			),
		),
	);
	app.post(
		"/interviews/reviews/:reviewId/resolve",
		assessmentBody,
		async (c) => {
			const input = await readBody(c, resolveFeedbackReviewSchema);
			return c.json(
				interviewResultSchema.parse(
					await changeFeedbackReview(
						database,
						config,
						c.get("staff").id,
						uuidParam(c.req.param("reviewId")),
						{
							action: "resolve",
							commandId: input.commandId,
							resolution: input,
						},
					),
				),
			);
		},
	);
	app.post("/interviews/reviews/:reviewId/acknowledge", smallBody, async (c) =>
		c.json(
			interviewResultSchema.parse(
				await changeFeedbackReview(
					database,
					config,
					c.get("staff").id,
					uuidParam(c.req.param("reviewId")),
					{
						action: "acknowledge",
						...(await readBody(c, acknowledgeFeedbackReviewSchema)),
					},
				),
			),
		),
	);
	app.get("/interviews/:id", async (c) =>
		c.json(
			hrInterviewSchema.parse(
				await getHrRound(
					database,
					uuidParam(c.req.param("id")),
					currentTime(config),
					config.domains,
				),
			),
		),
	);
	app.get("/interviews/:id/assessment", async (c) => {
		const known = c.req.header("If-None-Match");
		const view = await getHrAssessment(
			database,
			config,
			c.get("staff").id,
			uuidParam(c.req.param("id")),
			known,
		);
		c.header("ETag", view?.revisionTag ?? known);
		return view ? c.json(hrAssessmentSchema.parse(view)) : c.body(null, 304);
	});
	app.get("/interviews/:id/invitation", async (c) =>
		c.json(
			interviewInvitationSchema.parse(
				await copyInvitation(database, config, uuidParam(c.req.param("id"))),
			),
		),
	);
	app.post("/interviews/:id/commands", smallBody, async (c) => {
		const input = await readBody(c, interviewCommandSchema);
		if (input.action === "start")
			throw new InterviewProblem(409, "invalid_transition");
		return c.json(
			interviewResultSchema.parse(
				await changeRound(
					database,
					config,
					c.get("staff").id,
					"hr",
					uuidParam(c.req.param("id")),
					input,
					input.action === "end" ? c.get("staffSession") : undefined,
				),
			),
		);
	});

	app.get("/my-interviews", async (c) => {
		const group = panelistRoundGroupSchema
			.optional()
			.safeParse(c.req.query("group"));
		if (!group.success) throw new InterviewProblem(400, "invalid_input");
		const result = await listAssignedRounds(
			database,
			c.get("staff").id,
			currentTime(config),
			pageNumber(c.req.query("page")),
			group.data,
		);
		return c.json(assignedInterviewsSchema.parse(result));
	});

	app.get("/my-interviews/dashboard", async (c) =>
		c.json(
			panelistDashboardSchema.parse(
				await getPanelistDashboard(
					database,
					c.get("staff").id,
					currentTime(config),
				),
			),
		),
	);

	app.get("/my-interviews/invitations/:id", async (c) =>
		c.json(
			interviewResultSchema.parse(
				await resolveStaffInvite(
					database,
					uuidParam(c.req.param("id")),
					c.get("staff").id,
				),
			),
		),
	);
	app.get("/my-interviews/:id", async (c) =>
		c.json(
			assignedInterviewSchema.parse(
				await getAssignedRound(
					database,
					uuidParam(c.req.param("id")),
					c.get("staff").id,
					currentTime(config),
				),
			),
		),
	);
	if (transport)
		app.get("/my-interviews/:id/live", async (c, next) => {
			const id = uuidParam(c.req.param("id"));
			const identity = c.get("staffSession");
			return transport.live.open(
				c,
				next,
				transport.trustedOrigins,
				id,
				async (binding) =>
					workspaceDescriptorSchema.parse(
						await readStaffWorkspace(
							database,
							config,
							id,
							identity,
							undefined,
							binding,
						),
					),
				identity.userId,
			);
		});
	app.get("/my-interviews/:id/workspace", async (c) =>
		c.json(
			workspaceDescriptorSchema.parse(
				await readStaffWorkspace(
					database,
					config,
					uuidParam(c.req.param("id")),
					c.get("staffSession"),
					undefined,
					c.req.header(workspaceBindingHeader),
					{},
				),
			),
		),
	);
	app.get("/my-interviews/:id/workspace/runs/:runId", async (c) =>
		c.json(
			codeRunOutputSchema.parse(
				await readStaffWorkspace(
					database,
					config,
					uuidParam(c.req.param("id")),
					c.get("staffSession"),
					undefined,
					c.req.header(workspaceBindingHeader),
					{ runId: uuidParam(c.req.param("runId")) },
				),
			),
		),
	);
	app.get("/my-interviews/:id/workspace/:kind", async (c) => {
		const kind = artifactKind(c.req.param("kind"));
		return c.json(
			artifactSnapshotSchema(kind).parse(
				await readStaffWorkspace(
					database,
					config,
					uuidParam(c.req.param("id")),
					c.get("staffSession"),
					kind,
					c.req.header(workspaceBindingHeader),
				),
			),
		);
	});
	app.post("/my-interviews/:id/commands", smallBody, async (c) => {
		const input = await readBody(c, interviewCommandSchema);
		if (input.action !== "start" && input.action !== "end")
			throw new InterviewProblem(409, "invalid_transition");
		const result = await changeRound(
			database,
			config,
			c.get("staff").id,
			"panelist",
			uuidParam(c.req.param("id")),
			input,
			input.action === "end" ? c.get("staffSession") : undefined,
		);
		logger.info(
			{
				stage:
					input.action === "start" ? "interview_started" : "interview_closed",
			},
			"Interview lifecycle",
		);
		return c.json(interviewResultSchema.parse(result));
	});
	app.get("/my-interviews/:id/concerns", async (c) =>
		c.json(
			concernViewSchema.parse(
				await readConcerns(
					database,
					config,
					uuidParam(c.req.param("id")),
					c.get("staffSession"),
				),
			),
		),
	);
	app.post(
		"/my-interviews/:id/concerns",
		bodyLimit({ maxSize: 28_672 }),
		async (c) =>
			c.json(
				concernEntrySchema.parse(
					await saveConcern(
						database,
						config,
						uuidParam(c.req.param("id")),
						c.get("staffSession"),
						await readBody(c, saveConcernSchema),
					),
				),
			),
	);
	app.get("/my-interviews/:id/assessment", async (c) => {
		const known = c.req.header("If-None-Match");
		const view = await getAssignedAssessment(
			database,
			config,
			c.get("staff").id,
			uuidParam(c.req.param("id")),
			known,
		);
		c.header("ETag", view?.revisionTag ?? known);
		return view ? c.json(assessmentViewSchema.parse(view)) : c.body(null, 304);
	});
	app.post("/my-interviews/:id/assessment/initialize", smallBody, async (c) =>
		c.json(
			interviewResultSchema.parse(
				await changeAssessment(
					database,
					config,
					c.get("staff").id,
					uuidParam(c.req.param("id")),
					{
						action: "initialize",
						...(await readBody(c, initializeAssessmentSchema)),
					},
				),
			),
		),
	);
	app.patch("/my-interviews/:id/assessment/draft", assessmentBody, async (c) =>
		c.json(
			interviewResultSchema.parse(
				await changeAssessment(
					database,
					config,
					c.get("staff").id,
					uuidParam(c.req.param("id")),
					{
						action: "draft",
						...(await readBody(c, saveAssessmentDraftSchema)),
					},
				),
			),
		),
	);
	app.post("/my-interviews/:id/assessment/submit", smallBody, async (c) =>
		c.json(
			interviewResultSchema.parse(
				await changeAssessment(
					database,
					config,
					c.get("staff").id,
					uuidParam(c.req.param("id")),
					{ action: "submit", ...(await readBody(c, submitAssessmentSchema)) },
				),
			),
		),
	);
	app.post("/my-interviews/:id/assessment/correct", assessmentBody, async (c) =>
		c.json(
			interviewResultSchema.parse(
				await correctAssessment(
					database,
					config,
					c.get("staff").id,
					uuidParam(c.req.param("id")),
					await readBody(c, correctAssessmentSchema),
				),
			),
		),
	);
	for (const [prefix, role] of [
		["/interviews", "hr"],
		["/my-interviews", "panelist"],
	] as const) {
		app.get(`${prefix}/:id/assessment/versions`, async (c) =>
			c.json(
				assessmentVersionListSchema.parse(
					await listAssessmentVersions(
						database,
						config,
						c.get("staff").id,
						role,
						uuidParam(c.req.param("id")),
						pageNumber(c.req.query("page")),
					),
				),
			),
		);
		app.get(`${prefix}/:id/assessment/versions/:versionId`, async (c) =>
			c.json(
				assessmentVersionDetailSchema.parse(
					await getAssessmentVersion(
						database,
						config,
						c.get("staff").id,
						role,
						uuidParam(c.req.param("id")),
						uuidParam(c.req.param("versionId")),
					),
				),
			),
		);
	}
	return app;
}
