import {
	type PreparationStatus,
	type PreparationView,
	preparationViewSchema,
} from "@studio/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Sparkles } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
	interviewMessage,
	interviewRequest,
	retryInterviewRead,
} from "../interviews/api";

export const pendingPreparation = (status?: PreparationStatus) =>
	status === "queued" || status === "generating";

export const preparationLabels: Record<PreparationStatus, string> = {
	idle: "Ready to generate",
	queued: "Queued",
	generating: "Generating",
	ready: "Saved suggestions",
	failed: "Generation failed",
	source_changed: "Source changed",
	unavailable: "Unavailable",
	busy: "Queue busy",
	rate_limited: "Regeneration limit reached",
	retired: "Previous suggestion unavailable",
};

const reasons = {
	source_missing:
		"Add or extract the required source text, or continue manually.",
	criteria_missing: "Initialize the assessment to use its frozen criteria.",
	disabled: "AI preparation is disabled.",
	synthetic_only:
		"Generation is available for the approved synthetic fixtures.",
	round_closed: "This round is closed to new generation.",
	interrupted: "Generation was interrupted. Try again.",
	timeout: "Generation timed out. Try again.",
	temporary: "Generation is temporarily unavailable. Try again shortly.",
	quota: "The provider quota is exhausted. Contact your administrator.",
	authentication:
		"The worker could not access the configured model. Contact your administrator.",
	refusal: "The provider declined this request. Continue manually.",
	invalid_output: "The suggestion could not be validated. Try again.",
};

export function preparationMessage(
	view: Pick<PreparationView, "status" | "reason">,
) {
	if (view.status === "ready" && view.reason === "disabled")
		return "New generation is disabled.";
	if (view.status === "source_changed")
		return "The source changed. Generate a new suggestion for the current text.";
	if (view.status === "busy") return "The queue is busy. Try again shortly.";
	if (view.status === "rate_limited")
		return "Wait a few minutes before regenerating.";
	return view.reason ? reasons[view.reason] : "";
}

export function usePreparation(path: string, enabled = true, actorId?: string) {
	const queryClient = useQueryClient();
	const key = actorId
		? (["preparation", path, actorId] as const)
		: (["preparation", path] as const);
	const query = useQuery({
		queryKey: key,
		queryFn: ({ signal }) =>
			interviewRequest(path, preparationViewSchema, { signal }),
		enabled,
		retry: retryInterviewRead,
		gcTime: actorId ? 0 : undefined,
		refetchInterval: ({ state }) =>
			pendingPreparation(state.data?.status) ? 1800 : false,
		refetchOnWindowFocus: "always",
	});
	const mutation = useMutation({
		mutationFn: (mode: "generate" | "regenerate") =>
			interviewRequest(path, preparationViewSchema, {
				data: { commandId: crypto.randomUUID(), mode },
			}),
		onMutate: async () => {
			await queryClient.cancelQueries({ queryKey: key });
		},
		onSuccess: (view) => queryClient.setQueryData(key, view),
	});
	return { query, mutation };
}

export function PreparationStatusPanel({
	label,
	preparation,
	children,
}: {
	label: string;
	preparation: ReturnType<typeof usePreparation>;
	children?: ReactNode;
}) {
	const { query, mutation } = preparation;
	const view = query.isError ? undefined : query.data;
	const active = pendingPreparation(view?.status);
	const error = query.error || mutation.error;
	const status = view?.status;
	const message = view && preparationMessage(view);
	return (
		<section
			aria-label={label}
			className="min-w-0 self-start rounded-xl border border-border bg-info/35"
		>
			<div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-3.5">
				<h3 className="flex min-w-0 items-center gap-2 text-sm font-semibold">
					<Sparkles
						className="size-4 shrink-0 text-info-foreground"
						aria-hidden
					/>
					{label}
				</h3>
				{view?.canGenerate && (
					<Button
						type="button"
						size="sm"
						variant="outline"
						disabled={active || mutation.isPending}
						onClick={() =>
							mutation.mutate(view.proposal ? "regenerate" : "generate")
						}
					>
						{view.proposal ? "Regenerate" : "Generate suggestions"}
					</Button>
				)}
				{query.isError && (
					<Button
						type="button"
						size="sm"
						variant="outline"
						onClick={() => void query.refetch()}
					>
						Retry status
					</Button>
				)}
			</div>
			<div
				role="status"
				className="space-y-1 px-4 pt-2 pb-3.5 text-sm text-muted-foreground"
			>
				{(mutation.isPending || query.isPending) && (
					<p>Checking preparation status…</p>
				)}
				{status && status !== "idle" && (
					<p>
						{preparationLabels[status]}
						{message && ` · ${message}`}
					</p>
				)}
				{view?.limited && <p>Generation uses only part of the source text.</p>}
				{error && <p>{interviewMessage(error)}</p>}
			</div>
			{view?.proposal && children && (
				<div className="border-t border-border px-4 py-3">{children}</div>
			)}
		</section>
	);
}
