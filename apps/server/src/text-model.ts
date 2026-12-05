import { createOpenAI, type OpenAIProviderSettings } from "@ai-sdk/openai";

export function studioAiProvider(env: NodeJS.ProcessEnv) {
	const provider = env.STUDIO_AI_PROVIDER?.trim() || "openai";
	if (provider === "lmstudio" || provider === "openai") return provider;
	throw new Error("STUDIO_AI_PROVIDER must be openai or lmstudio");
}

export function isLoopbackStudio(env: NodeJS.ProcessEnv) {
	return (
		env.STUDIO_AUTH_ALLOW_LOOPBACK === "true" &&
		/^http:\/\/127\.0\.0\.1(?::\d+)?\/?$/.test(env.STUDIO_AUTH_ORIGIN ?? "")
	);
}

export function lmStudioConfig(env: NodeJS.ProcessEnv) {
	if (!isLoopbackStudio(env)) return;
	const model = env.STUDIO_LM_STUDIO_MODEL?.trim();
	if (!model) return;
	const url = URL.parse(
		env.STUDIO_LM_STUDIO_BASE_URL?.trim() || "http://127.0.0.1:1234/v1",
	);
	if (
		!url ||
		(url.protocol !== "http:" && url.protocol !== "https:") ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	)
		return;
	return { model, baseURL: url.href.replace(/\/+$/, "") };
}

export function lmStudioModel(
	{ model, baseURL }: { model: string; baseURL: string },
	env: NodeJS.ProcessEnv,
	fetch?: OpenAIProviderSettings["fetch"],
) {
	return createOpenAI({
		name: "lmstudio",
		baseURL,
		apiKey: env.STUDIO_LM_STUDIO_API_KEY?.trim() || "lmstudio",
		fetch,
	}).chat(model);
}
