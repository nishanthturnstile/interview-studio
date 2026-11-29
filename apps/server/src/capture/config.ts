import { z } from "zod";
import { fakeSpeech } from "./fake.ts";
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

export function interviewFeatureMode(value?: string) {
	if (value === undefined || value === "" || value === "approved")
		return "approved";
	if (value === "fake") return "fake";
	return "disabled";
}

export function configuredSpeech(env: NodeJS.ProcessEnv) {
	const mode = interviewFeatureMode(env.STUDIO_CAPTURE_MODE);
	if (mode === "fake") return fakeSpeech;
	if (mode === "disabled") return;
	const approved = providerApproval(env);
	const key = env.STUDIO_CAPTURE_OPENAI_API_KEY?.trim();
	const model = env.STUDIO_CAPTURE_MODEL || "gpt-live-transcribe";
	if (approved?.speech.model === model && key)
		return realtimeSpeech(key, model, approved.speech.project);
}

export function captureRetentionDays(env: NodeJS.ProcessEnv) {
	const configured = Number(env.STUDIO_CAPTURE_RETENTION_DAYS ?? 7);
	return Number.isInteger(configured) && configured > 0 && configured <= 30
		? configured
		: 7;
}
