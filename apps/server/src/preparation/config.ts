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

export function preparationConfig(env = process.env) {
	const mode =
		env.STUDIO_PREPARATION_MODE === "synthetic" ? "synthetic" : "disabled";
	return {
		mode,
		model: env.STUDIO_PREPARATION_MODEL?.trim() || "gpt-6-luna",
	} as const;
}

export type PreparationConfig =
	| ReturnType<typeof preparationConfig>
	| { mode: "fake"; model: string };
