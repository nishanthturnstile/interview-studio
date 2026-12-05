import { z } from "zod";
import {
	localApprovalRecord,
	providerApproval,
	readLocalApproval,
} from "../capture/config.ts";
import { lmStudioConfig, studioAiProvider } from "../text-model.ts";

export const preparationQueues = {
	profiles: "preparation-profiles",
	questions: "preparation-questions",
};
export const preparationDeadline = 25_000;
export const promptVersion = 1;
export const schemaVersion = 1;
export const preparationRetention = 14 * 24 * 60 * 60;
export const preparationQueueOptions = {
	policy: "singleton",
	expireInSeconds: 45,
	retryLimit: 2,
	retryDelay: 2,
	retryBackoff: true,
	retryDelayMax: 8,
	retentionSeconds: 3600,
	deleteAfterSeconds: 3600,
} as const;

export type HostedPreparationConfig =
	| { mode: "synthetic"; model: string }
	| { mode: "approved"; model: string; reference: string; project?: string };

type RuntimePreparationConfig =
	| HostedPreparationConfig
	| { mode: "local"; model: string; baseURL: string }
	| { mode: "disabled"; model: string };

export type PreparationConfig =
	| RuntimePreparationConfig
	| { mode: "fake"; model: string };

const localApproval = localApprovalRecord.extend({
	model: z.string().trim().min(1),
});

export function preparationConfig(env = process.env): RuntimePreparationConfig {
	const model = env.STUDIO_PREPARATION_MODEL?.trim() || "gpt-6-luna";
	if (studioAiProvider(env) === "lmstudio") {
		const local = lmStudioConfig(env);
		if (
			local &&
			(!env.STUDIO_PREPARATION_MODE ||
				env.STUDIO_PREPARATION_MODE === "approved")
		)
			return { mode: "local", ...local };
		return { mode: "disabled", model: local?.model ?? "" };
	}
	if (env.STUDIO_PREPARATION_MODE === "synthetic")
		return { mode: "synthetic", model };
	if (env.STUDIO_PREPARATION_MODE === "approved") {
		const approved = providerApproval(env);
		const project = approved?.text.project.trim();
		if (project && approved?.text.model === model)
			return {
				mode: "approved",
				model,
				project,
				reference: approved.reference,
			};
		const record = readLocalApproval(
			env,
			env.STUDIO_LOCAL_PREPARATION_APPROVAL,
			localApproval,
		);
		if (record?.model === model)
			return { mode: "approved", model, reference: record.reference };
	}
	return { mode: "disabled", model };
}
