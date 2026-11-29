import {
	type AssessmentCriteria,
	type AssistanceTask,
	type assistanceProposalSchema,
	assistanceViewSchema,
	type EvidenceView,
} from "@studio/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Sparkles } from "lucide-react";
import { useState } from "react";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { interviewRequest, useCommandKey } from "./api";
import { InterviewAlert } from "./display";

const response = z.object({ id: z.uuid() });
type Proposal = z.infer<typeof assistanceProposalSchema>;
const kinds = {
	question: "Follow-up question",
	feedback: "Skill feedback",
	summary: "Evidence summary",
	topic: "Unresolved L2 topic",
	missing: "Missing evidence",
};

function SourceChoices({
	title,
	options,
	chosen,
	onChange,
	limit,
}: {
	title: string;
	options: { id: string; text: string }[];
	chosen: string[];
	onChange: (value: string[]) => void;
	limit: number;
}) {
	if (!options.length) return null;
	return (
		<fieldset className="space-y-1 text-sm">
			<legend className="mb-1 font-medium">{title}</legend>
			{options.map(({ id, text }) => (
				<label key={id} className="flex min-w-0 items-start gap-2">
					<input
						className="mt-0.5 size-4 shrink-0 accent-primary"
						type="checkbox"
						checked={chosen.includes(id)}
						disabled={!chosen.includes(id) && chosen.length === limit}
						onChange={(event) =>
							onChange(
								event.target.checked
									? [...chosen, id]
									: chosen.filter((value) => value !== id),
							)
						}
					/>
					<span className="break-words">{text}</span>
				</label>
			))}
		</fieldset>
	);
}

export function InterviewAssistance({
	path,
	staffId,
	headingId,
	criteria,
	evidence,
	transcript,
	onApply,
}: {
	path: string;
	staffId: string;
	headingId: string;
	criteria: AssessmentCriteria;
	evidence: EvidenceView;
	transcript: EvidenceView["transcript"];
	onApply: (proposal: Proposal) => void;
}) {
	const client = useQueryClient();
	const key = ["interview-assistance", staffId, path];
	const request = useQuery({
		queryKey: key,
		queryFn: ({ signal }) =>
			interviewRequest(`${path}/assistance`, assistanceViewSchema, { signal }),
		gcTime: 0,
		refetchInterval: ({ state }) =>
			state.data?.requests.some(
				({ status }) => status === "running" || status === "queued",
			)
				? 1500
				: state.data?.availability === "worker"
					? 5000
					: false,
	});
	const command = useCommandKey();
	const [task, setTask] = useState<AssistanceTask>();
	const [askedIds, setAsked] = useState<string[]>([]);
	const [segmentIds, setSegments] = useState<string[]>([]);
	const [evidenceIds, setEvidence] = useState<string[]>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<unknown>();
	const view = request.error ? undefined : request.data;

	async function write(
		suffix: string,
		data: object,
		after?: () => void,
		reuse = false,
	) {
		setBusy(true);
		setError(undefined);
		try {
			await interviewRequest(`${path}/assistance${suffix}`, response, {
				data: reuse
					? { ...data, commandId: crypto.randomUUID() }
					: command(data),
			});
			after?.();
		} catch (problem) {
			setError(problem);
		} finally {
			await client.invalidateQueries({ queryKey: key });
			setBusy(false);
		}
	}

	const asked = evidence.asked.map(({ id, text }) => ({ id, text }));
	const segments = transcript
		.filter(({ gap }) => !gap)
		.map(({ id, text }) => ({ id, text: text.slice(0, 180) }));
	const selected = evidence.selected.flatMap(({ id, content }) =>
		content.kind === "artifact"
			? content.artifactKind === "code"
				? [{ id, text: content.label }]
				: []
			: [{ id, text: content.text.slice(0, 180) }],
	);

	return (
		<section className="min-w-0 space-y-3 rounded-xl border border-border bg-info/30 p-4">
			<h3
				id={headingId}
				tabIndex={-1}
				className="flex scroll-mt-24 items-center gap-2 text-base font-semibold tracking-tight"
			>
				<Sparkles
					className="size-4 shrink-0 text-info-foreground"
					aria-hidden
				/>
				Private AI assistance
			</h3>
			{request.isPending && (
				<p role="status" className="text-sm text-muted-foreground">
					Checking assistance availability…
				</p>
			)}
			{request.error && (
				<div className="space-y-2">
					<InterviewAlert error={request.error} />
					<Button
						type="button"
						variant="outline"
						size="sm"
						onClick={() => void request.refetch()}
					>
						Retry assistance
					</Button>
				</div>
			)}
			{view?.fixture && (
				<p className="text-sm text-muted-foreground">
					Demo mode uses sample suggestions.
				</p>
			)}
			{view && !view.enabled && (
				<p role="status" className="text-sm text-muted-foreground">
					{view.availability === "setup"
						? "AI assistance is awaiting provider setup."
						: view.availability === "worker"
							? "AI assistance is waiting for its worker."
							: "AI assistance is disabled for this environment."}{" "}
					You can continue with manual feedback.
				</p>
			)}
			{error != null && <InterviewAlert error={error} />}
			{view?.enabled && (
				<div className="flex flex-wrap gap-2">
					{view.canFollowUp && (
						<Button
							type="button"
							size="sm"
							variant="outline"
							onClick={() => setTask("follow_up")}
						>
							Suggest a follow-up
						</Button>
					)}
					<Button
						type="button"
						size="sm"
						variant="outline"
						onClick={() => setTask("feedback")}
					>
						Draft skill feedback
					</Button>
				</div>
			)}
			{task && view?.enabled && (
				<fieldset
					className="min-w-0 space-y-3 rounded-lg border border-border bg-card p-3"
					disabled={busy}
				>
					<legend className="px-1 text-sm font-medium">
						Choose sources for{" "}
						{task === "follow_up" ? "the follow-up" : "the draft"}
					</legend>
					<SourceChoices
						title="Asked questions"
						options={asked}
						chosen={askedIds}
						onChange={setAsked}
						limit={8}
					/>
					<SourceChoices
						title="Transcript lines on this page"
						options={segments}
						chosen={segmentIds}
						onChange={setSegments}
						limit={12}
					/>
					<SourceChoices
						title="Selected evidence"
						options={selected}
						chosen={evidenceIds}
						onChange={setEvidence}
						limit={6}
					/>
					{segmentIds.length > 0 && (
						<p className="text-sm text-muted-foreground">
							{segmentIds.length} transcript lines selected
						</p>
					)}
					{askedIds.length + segmentIds.length + evidenceIds.length > 0 && (
						<Button
							type="button"
							size="sm"
							variant="ghost"
							onClick={() => {
								setAsked([]);
								setSegments([]);
								setEvidence([]);
							}}
						>
							Clear selected sources
						</Button>
					)}
					<div className="flex flex-wrap gap-2">
						<Button
							type="button"
							size="sm"
							disabled={
								(task === "follow_up" && !view.canFollowUp) ||
								view.requests.some(
									(item) =>
										item.task === task &&
										["queued", "running"].includes(item.status),
								)
							}
							onClick={() =>
								void write(
									"",
									{
										task,
										askedIds: askedIds.filter((id) =>
											asked.some((item) => item.id === id),
										),
										segmentIds,
										evidenceIds: evidenceIds.filter((id) =>
											selected.some((item) => item.id === id),
										),
									},
									() => setTask(undefined),
								)
							}
						>
							Request {task === "follow_up" ? "follow-up" : "draft"}
						</Button>
						<Button
							type="button"
							size="sm"
							variant="ghost"
							onClick={() => setTask(undefined)}
						>
							Cancel
						</Button>
					</div>
				</fieldset>
			)}
			{view?.requests.map((item) => (
				<div
					key={item.id}
					className="min-w-0 space-y-3 border-t border-border pt-3 text-sm"
				>
					<p className="font-medium">
						{item.task === "follow_up"
							? "Follow-up suggestions"
							: "Feedback draft"}
					</p>
					{(item.status === "queued" || item.status === "running") && (
						<p role="status">Generating suggestions…</p>
					)}
					{item.status === "failed" && (
						<p role="status">
							Suggestions are unavailable
							{item.failure === "refusal" ? " for the selected material" : ""}.
							You can continue with manual feedback.
						</p>
					)}
					{item.status === "stale" && (
						<p role="status">
							The interview or selected sources changed. Request a new draft if
							needed.
						</p>
					)}
					{item.status === "ready" && !item.proposals.length && (
						<p>No suggestions were generated.</p>
					)}
					{item.proposals.map((proposal) => (
						<div
							key={proposal.id}
							className="space-y-2 rounded-lg border border-border bg-card p-3"
						>
							<p className="font-medium">
								{kinds[proposal.kind]}{" "}
								{proposal.skillId &&
									`· ${criteria.skills.find(({ id }) => id === proposal.skillId)?.name ?? ""}`}
							</p>
							{proposal.state === "dismissed" ? (
								<p className="text-muted-foreground">Dismissed</p>
							) : (
								<>
									<p className="whitespace-pre-wrap break-words">
										{proposal.text}
									</p>
									{proposal.sources.length > 0 && (
										<ul className="space-y-1 rounded-md bg-card px-3 py-2 text-xs leading-relaxed text-muted-foreground">
											{proposal.sources.map((id) => (
												<li className="break-words" key={id}>
													{[...segments, ...selected].find(
														(source) => source.id === id,
													)?.text ??
														"Source on another transcript page or since removed"}
												</li>
											))}
										</ul>
									)}
									{proposal.state === "applied" && (
										<p className="text-muted-foreground">
											Copied to the editor.{" "}
											{proposal.kind === "feedback"
												? "Save the draft to keep it."
												: "Review and save it in the form."}
										</p>
									)}
									<div className="flex flex-wrap gap-2">
										{proposal.kind !== "missing" && (
											<Button
												type="button"
												size="sm"
												variant="outline"
												disabled={busy}
												onClick={() =>
													void write(
														"/review",
														{ proposalId: proposal.id, action: "apply" },
														() => onApply(proposal),
														proposal.state === "applied",
													)
												}
											>
												{proposal.state === "applied"
													? "Use again"
													: proposal.kind === "question"
														? "Use question"
														: "Use draft"}
											</Button>
										)}
										{proposal.state === "untouched" && (
											<Button
												type="button"
												size="sm"
												variant="ghost"
												disabled={busy}
												onClick={() =>
													void write("/review", {
														proposalId: proposal.id,
														action: "dismiss",
													})
												}
											>
												Dismiss
											</Button>
										)}
									</div>
								</>
							)}
						</div>
					))}
				</div>
			))}
		</section>
	);
}
