import { hash } from "node:crypto";
import { expect, test } from "vite-plus/test";
import {
	type AssistancePrompt,
	assistanceConfig,
	configuredAssistance,
	openAiAssistance,
	validateDrafts,
} from "./assistance-provider.ts";

import { configuredSpeech, interviewFeatureMode } from "./config.ts";

const skillId = "2a49701b-0614-438b-b64a-f0b2ab17df19";
const askedId = "1590dc5b-fb90-4e84-8b83-9c1efe229228";
const source = {
	id: "939e1900-e26a-4966-b395-6d21aece8954",
	kind: "transcript",
	text: "I tested the function with an empty list and with two equal values.",
};
const fixture = (task: AssistancePrompt["task"]): AssistancePrompt => ({
	task,
	level: "l1",
	skills: [{ id: skillId, name: "Test coverage" }],
	asked: [
		{
			id: askedId,
			text: "How did you verify the function?",
			skillIds: [skillId],
			sources: [source.id],
		},
	],
	sources: [{ ...source }],
});
const draft = {
	kind: "feedback",
	text: "The example included an empty list and two equal values.",
	skillId,
	askedId,
	sources: [source.id],
};

test("defaults both features to approved mode and gates dispatch on the matching provider configuration", () => {
	const project = {
		project: "fixture-project",
		terms: "fixture",
		settings: "fixture",
		retention: "fixture",
	};
	const env = {
		STUDIO_INTERVIEW_PROVIDER_APPROVAL: JSON.stringify({
			reference: "test",
			approver: "test",
			approvedUse: "fixture",
			text: { ...project, endpoint: "/v1/responses", model: "gpt-5.4-mini" },
			speech: {
				...project,
				endpoint: "/v1/realtime",
				model: "gpt-live-transcribe",
			},
		}),
		STUDIO_CAPTURE_OPENAI_API_KEY: "fixture-speech-key",
		STUDIO_ASSISTANCE_OPENAI_API_KEY: "fixture-text-key",
	};
	expect(interviewFeatureMode()).toBe("approved");
	expect(assistanceConfig({}).mode).toBe("approved");
	expect(configuredAssistance(env).provider).toBeTypeOf("function");
	expect(configuredSpeech(env)).toBeTypeOf("function");
	expect(
		configuredAssistance({ ...env, STUDIO_ASSISTANCE_MODEL: "other" }).provider,
	).toBeUndefined();
	expect(
		configuredSpeech({ ...env, STUDIO_CAPTURE_MODE: "disabled" }),
	).toBeUndefined();
	expect(
		configuredSpeech({ STUDIO_CAPTURE_OPENAI_API_KEY: "fixture-speech-key" }),
	).toBeUndefined();
	expect(
		configuredAssistance({
			...env,
			STUDIO_INTERVIEW_ASSISTANCE_MODE: "disabled",
		}).provider,
	).toBeUndefined();
});

test("rejects unrelated evidence, wrong task output and decisions", () => {
	const prompt = fixture("feedback");
	expect(validateDrafts(prompt, { drafts: [draft] })).toEqual([draft]);
	expect(() =>
		validateDrafts(fixture("follow_up"), { drafts: [draft] }),
	).toThrow("invalid_output");
	expect(() =>
		validateDrafts(prompt, { drafts: [{ ...draft, sources: [askedId] }] }),
	).toThrow("invalid_output");
	expect(() =>
		validateDrafts(prompt, { drafts: [{ ...draft, sources: [] }] }),
	).toThrow("invalid_output");
	expect(() =>
		validateDrafts(prompt, {
			drafts: [{ ...draft, text: "Do not hire this candidate." }],
		}),
	).toThrow("invalid_output");
	expect(
		configuredAssistance({
			STUDIO_INTERVIEW_ASSISTANCE_MODE: "approved",
			STUDIO_ASSISTANCE_OPENAI_API_KEY: "fixture",
		}).provider,
	).toBeUndefined();
});

test("uses strict Responses output without storage", async () => {
	const provider = openAiAssistance("gpt-5.4-mini", {
		apiKey: "local-fixture",
		fetch: async (resource, options) => {
			expect(String(resource)).toBe("https://api.openai.com/v1/responses");
			expect(JSON.parse(String(options?.body))).toMatchObject({
				store: false,
				text: { format: { type: "json_schema", strict: true } },
			});
			return Response.json({
				id: "resp_fixture",
				model: "gpt-5.4-mini",
				output: [
					{
						type: "message",
						id: "msg_fixture",
						role: "assistant",
						phase: "final_answer",
						content: [
							{
								type: "output_text",
								text: JSON.stringify({ drafts: [draft] }),
								annotations: [],
							},
						],
					},
				],
				usage: { input_tokens: 100, output_tokens: 30 },
			});
		},
	});
	const prompt = fixture("feedback");
	const result = await provider(prompt, AbortSignal.timeout(5000));
	expect(validateDrafts(prompt, result.output)).toEqual([draft]);
	expect(result).toMatchObject({ inputTokens: 100, outputTokens: 30 });
});

test("enables local interview adapters independently for their approved models", () => {
	const apiKey = "shared-fixture-key";
	const env = {
		STUDIO_AUTH_ORIGIN: "http://127.0.0.1:3000",
		STUDIO_AUTH_ALLOW_LOOPBACK: "true",
		STUDIO_CAPTURE_OPENAI_API_KEY: apiKey,
		STUDIO_ASSISTANCE_OPENAI_API_KEY: apiKey,
		STUDIO_LOCAL_INTERVIEW_APPROVAL: JSON.stringify({
			reference: "local-fixture",
			approver: "Fixture operator",
			approvedUse: "Local interview rehearsal",
			text: "gpt-5.4-mini",
			speech: "gpt-live-transcribe",
		}),
	};
	expect(configuredSpeech(env)).toBeTypeOf("function");
	expect(configuredAssistance(env).provider).toBeTypeOf("function");
	expect(
		configuredSpeech({ ...env, STUDIO_CAPTURE_MODEL: "other" }),
	).toBeUndefined();
	expect(
		configuredAssistance({ ...env, STUDIO_ASSISTANCE_MODEL: "other" }).provider,
	).toBeUndefined();
	const remote = { ...env, STUDIO_AUTH_ORIGIN: "https://studio.example.test" };
	expect(configuredSpeech(remote)).toBeUndefined();
	expect(configuredAssistance(remote).provider).toBeUndefined();
});

const hosted = process.env.STUDIO_TEST_HOSTED_ASSISTANCE === "1";
test.skipIf(!hosted)(
	"validates follow-up and feedback with canonical hosted fixtures",
	async () => {
		const apiKey =
			process.env.STUDIO_ASSISTANCE_OPENAI_API_KEY ??
			process.env.STUDIO_PREPARATION_OPENAI_API_KEY;
		if (!apiKey) throw new Error("Hosted fixture credential missing");
		const provider = openAiAssistance(
			process.env.STUDIO_ASSISTANCE_MODEL || "gpt-5.4-mini",
			{ apiKey },
		);
		const manifest =
			"9cce12a92082941b749f4993e8ced8f2ead0348ebf56fd53639b61d8d5a22aff";
		for (const task of ["follow_up", "feedback"] as const) {
			const prompt = fixture(task);
			expect(
				hash(
					"sha256",
					JSON.stringify({
						skills: prompt.skills,
						asked: prompt.asked,
						sources: prompt.sources,
					}),
				),
			).toBe(manifest);
			const start = performance.now();
			const result = await provider(prompt, AbortSignal.timeout(25_000));
			const drafts = validateDrafts(prompt, result.output);
			expect(drafts.length).toBeGreaterThan(0);
			expect(
				drafts.some(
					({ kind }) =>
						kind === (task === "feedback" ? "feedback" : "question"),
				),
			).toBe(true);
			console.info({
				task,
				drafts: drafts.length,
				ms: Math.round(performance.now() - start),
				inputTokens: result.inputTokens,
				outputTokens: result.outputTokens,
			});
		}
	},
	60_000,
);
