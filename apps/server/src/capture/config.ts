import { z } from "zod";
import { isLoopbackStudio, studioAiProvider } from "../text-model.ts";
import { fakeSpeech } from "./fake.ts";
import { localSpeech } from "./local-speech.ts";
import { realtimeSpeech } from "./realtime.ts";

const approval = z.object({
	reference: z.string().trim().min(1).max(240),
	approver: z.string().trim().min(1).max(120),
	approvedUse: z.string().trim().min(1).max(500),
	text: z.object({
		project: z.string().min(1),
		model: z.string().min(1),
		endpoint: z.literal("/v1/responses"),
		terms: z.string().min(1),
		settings: z.string().min(1),
		retention: z.string().min(1),
	}),
	speech: z.object({
		project: z.string().min(1),
		model: z.string().min(1),
		endpoint: z.literal("/v1/realtime"),
		terms: z.string().min(1),
		settings: z.string().min(1),
		retention: z.string().min(1),
	}),
});

export function providerApproval(env: NodeJS.ProcessEnv) {
	try {
		return approval.parse(
			JSON.parse(env.STUDIO_INTERVIEW_PROVIDER_APPROVAL ?? ""),
		);
	} catch {
		return undefined;
	}
}

export const localApprovalRecord = z.strictObject({
	reference: z.string().trim().min(1),
	approver: z.string().trim().min(1),
	approvedUse: z.string().trim().min(1),
});

export function readLocalApproval<T>(
	env: NodeJS.ProcessEnv,
	record: string | undefined,
	schema: z.ZodType<T>,
) {
	if (!isLoopbackStudio(env)) return;
	try {
		return schema.parse(JSON.parse(record ?? ""));
	} catch {
		return;
	}
}

const localInterviewApproval = localApprovalRecord.extend({
	text: z.string().trim().min(1),
	speech: z.string().trim().min(1),
});

export function interviewProviderApproval(
	env: NodeJS.ProcessEnv,
	kind: "speech" | "text",
	model: string,
): { reference: string; project?: string } | undefined {
	const approved = providerApproval(env);
	if (approved?.[kind].model === model)
		return { reference: approved.reference, project: approved[kind].project };
	const local = readLocalApproval(
		env,
		env.STUDIO_LOCAL_INTERVIEW_APPROVAL,
		localInterviewApproval,
	);
	if (local?.[kind] === model) return { reference: local.reference };
}

export function interviewFeatureMode(value?: string) {
	if (value === undefined || value === "" || value === "approved")
		return "approved";
	if (value === "fake") return "fake";
	return "disabled";
}

export function captureMode(env: NodeJS.ProcessEnv) {
	if (env.STUDIO_CAPTURE_MODE === "local")
		return isLoopbackStudio(env) ? "local" : "disabled";
	const mode = interviewFeatureMode(env.STUDIO_CAPTURE_MODE);
	if (studioAiProvider(env) === "lmstudio")
		return mode !== "disabled" && isLoopbackStudio(env) ? "fake" : "disabled";
	return mode;
}

export function configuredSpeech(env: NodeJS.ProcessEnv) {
	const mode = captureMode(env);
	if (mode === "fake") return fakeSpeech;
	if (mode === "disabled") return;
	if (mode === "local") {
		const base = URL.parse(
			env.STUDIO_CAPTURE_LOCAL_URL?.trim() || "http://127.0.0.1:8178",
		);
		if (
			base?.protocol === "http:" &&
			["127.0.0.1", "localhost", "[::1]", "host.docker.internal"].includes(
				base.hostname,
			) &&
			!base.username &&
			!base.password &&
			base.pathname === "/" &&
			!base.search &&
			!base.hash
		)
			return localSpeech(base);
		return;
	}
	const key = env.STUDIO_CAPTURE_OPENAI_API_KEY?.trim();
	const model = env.STUDIO_CAPTURE_MODEL || "gpt-live-transcribe";
	const approved = interviewProviderApproval(env, "speech", model);
	if (approved && key) return realtimeSpeech(key, model, approved.project);
}

export function captureRetentionDays(env: NodeJS.ProcessEnv) {
	const configured = Number(env.STUDIO_CAPTURE_RETENTION_DAYS ?? 7);
	return Number.isInteger(configured) && configured > 0 && configured <= 30
		? configured
		: 7;
}
