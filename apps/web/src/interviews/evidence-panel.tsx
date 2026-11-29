import {
	type AssessmentCriteria,
	type AssessmentDraft,
	type EvidenceContent,
	type EvidenceView,
	type evidenceCommandSchema,
	evidenceViewSchema,
	type Round,
	workspaceDescriptorSchema,
} from "@studio/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, FileText } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { FieldLabel } from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";
import { accessDenied, interviewRequest, useCommandKey } from "./api";
import { PinnedRevision, sourceLabel } from "./approved-evidence";
import { InterviewAlert } from "./display";
import { InterviewAssistance } from "./interview-assistance";

const resultSchema = z.object({ id: z.uuid() });
type EvidenceEdit<T = z.input<typeof evidenceCommandSchema>> = T extends unknown
	? Omit<T, "commandId" | "revision">
	: never;
const sectionClass =
	"min-w-0 space-y-3 border-t border-border pt-4 first:border-t-0 first:pt-0";
const inputClass =
	"min-h-10 min-w-0 max-w-full rounded-md border border-input bg-background px-2.5 text-sm focus-visible:outline-2 focus-visible:outline-ring";

export function evidenceLabel(content: EvidenceContent) {
	switch (content.kind) {
		case "artifact":
			return content.label;
		case "topic":
			return `Unresolved topic · ${content.text}`;
		default:
			return content.text;
	}
}

export function useInterviewEvidence(
	roundPath: string,
	staffId: string,
	enabled: boolean,
	after: string | null = null,
) {
	return useQuery({
		queryKey: ["interview-evidence", staffId, roundPath, after],
		queryFn: ({ signal }) =>
			interviewRequest(
				`${roundPath}/evidence${after ? `?after=${after}` : ""}`,
				evidenceViewSchema,
				{ signal },
			),
		enabled,
		gcTime: 0,
		refetchInterval: ({ state }) =>
			accessDenied(state.error) || state.data?.expired ? false : 4000,
	});
}

export function InterviewEvidencePanel({
	roundPath,
	staffId,
	anchorId,
	jump,
	level,
	questions,
	criteria,
	current,
	disabled,
	onApplyFeedback,
}: {
	roundPath: string;
	staffId: string;
	anchorId: string;
	jump: number;
	level: Round;
	questions: AssessmentDraft["questions"];
	criteria: AssessmentCriteria;
	current: EvidenceView;
	disabled: boolean;
	onApplyFeedback: (skillId: string, text: string) => void;
}) {
	const prefix = useId();
	const client = useQueryClient();
	const command = useCommandKey();
	const [error, setError] = useState<unknown>();
	const [pending, setPending] = useState(false);
	const [open, setOpen] = useState(false);
	const details = useRef<HTMLDetailsElement>(null);
	const [lastJump, setLastJump] = useState(0);
	useEffect(() => {
		const element = details.current;
		if (lastJump === jump || !element) return;
		if (!element.open) {
			element.open = true;
			return;
		}
		if (!open) return;
		element.querySelector("summary")?.focus({ preventScroll: true });
		element.scrollIntoView({ block: "start" });
		setLastJump(jump);
	}, [jump, lastJump, open]);
	const [pages, setPages] = useState<string[]>([]);
	const after = pages.at(-1) ?? null;
	const focusField = (suffix: string) =>
		requestAnimationFrame(() => {
			const target = document.getElementById(`${prefix}-${suffix}`);
			target?.focus({ preventScroll: true });
			target?.scrollIntoView({ block: "center" });
		});
	const page = useInterviewEvidence(roundPath, staffId, open && !!after, after);
	const [questionId, setQuestionId] = useState("");
	const [suggested, setSuggested] = useState<{ id: string; text: string }>();
	const availableQuestions = suggested ? [...questions, suggested] : questions;
	const [askedText, setAskedText] = useState("");
	const [notes, setNotes] = useState("");
	const [skills, setSkills] = useState<string[]>([]);
	const [askedId, setAskedId] = useState("");
	const [linked, setLinked] = useState<string[]>([]);
	const [summary, setSummary] = useState("");
	const [topic, setTopic] = useState("");
	const [excerpt, setExcerpt] = useState<{ id: string; text: string }>();
	const [pinLabel, setPinLabel] = useState("");
	const [pinKind, setPinKind] = useState<"code" | "board">("code");
	const [heads, setHeads] =
		useState<z.infer<typeof workspaceDescriptorSchema>["heads"]>();
	const transcript = after ? (page.error ? undefined : page.data) : current;

	const pinRevision = heads?.[pinKind].revisionId;

	async function write(values: EvidenceEdit, onSuccess?: () => void) {
		if (pending || disabled) return;
		setPending(true);
		setError(undefined);
		try {
			await interviewRequest(`${roundPath}/evidence`, resultSchema, {
				data: command({ ...values, revision: current.revision }),
			});
			onSuccess?.();
		} catch (problem) {
			setError(problem);
		} finally {
			await client.invalidateQueries({
				queryKey: ["interview-evidence", staffId, roundPath],
			});
			setPending(false);
		}
	}

	async function readHeads() {
		setPending(true);
		setError(undefined);
		try {
			const data = await interviewRequest(
				`${roundPath}/workspace`,
				workspaceDescriptorSchema,
			);
			setHeads(data.heads);
		} catch (problem) {
			setError(problem);
		} finally {
			setPending(false);
		}
	}

	if (current.expired)
		return (
			<p
				id={anchorId}
				tabIndex={-1}
				className="scroll-mt-24 text-sm text-muted-foreground"
			>
				Temporary interview evidence has expired.
			</p>
		);
	return (
		<details
			id={anchorId}
			ref={details}
			className="@container/evidence group/evidence scroll-mt-24 min-w-0 rounded-xl border border-border bg-card"
			onToggle={(event) => setOpen(event.currentTarget.open)}
		>
			<summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-2 rounded-xl px-4 py-3.5 font-semibold tracking-tight focus-visible:outline-2 focus-visible:outline-ring sm:px-6 [&::-webkit-details-marker]:hidden">
				<FileText
					aria-hidden
					className="size-4 shrink-0 text-info-foreground"
				/>
				<span className="min-w-0 flex-1">Private transcript and evidence</span>
				{current.selected.length > 0 && (
					<span className="rounded-md bg-info px-2 py-0.5 text-sm text-info-foreground">
						{current.selected.length} selected
					</span>
				)}
				<ChevronDown
					aria-hidden
					className="size-4 shrink-0 text-muted-foreground group-open/evidence:rotate-180"
				/>
			</summary>
			{open && (
				<fieldset
					className="min-w-0 space-y-5 border-t border-border px-4 pt-3 pb-5 sm:px-6"
					disabled={pending || disabled}
				>
					<nav
						aria-label="Private evidence sections"
						className="grid grid-cols-2 gap-x-3 rounded-lg bg-muted/70 px-3 py-1 text-sm sm:flex sm:flex-wrap sm:gap-x-5"
					>
						{[
							["asked", "Questions"],
							["transcript", "Transcript"],
							["selection", "Evidence"],
							["assistance", "AI assistance"],
						].map(([suffix, title]) => (
							<a
								key={suffix}
								href={`#${prefix}-${suffix}`}
								className="flex min-h-10 items-center font-semibold text-foreground underline-offset-4 hover:underline focus-visible:underline"
								onClick={(event) => {
									event.preventDefault();
									if (suffix) focusField(suffix);
								}}
							>
								{title}
							</a>
						))}
					</nav>
					{error != null && <InterviewAlert error={error} />}
					<div className="grid min-w-0 items-start gap-6 @min-[52rem]/evidence:grid-cols-[minmax(0,1.13fr)_minmax(0,0.87fr)]">
						<div className="min-w-0 space-y-6">
							<section className={sectionClass}>
								<h3
									id={`${prefix}-transcript`}
									tabIndex={-1}
									className="text-base font-semibold tracking-tight"
								>
									Transcript
								</h3>
								{!transcript?.transcript.length && (
									<p className="text-sm text-muted-foreground">
										{after && page.isPending
											? "Loading transcript…"
											: "No finalized captions on this page."}
									</p>
								)}
								{page.error && after && <InterviewAlert error={page.error} />}
								<ol className="max-h-[33rem] divide-y divide-border overflow-y-auto overscroll-contain pr-2">
									{transcript?.transcript.map((segment) => (
										<li
											className="space-y-2 py-3 text-sm [overflow-wrap:anywhere]"
											key={segment.id}
										>
											<p className="inline-flex rounded-md bg-info/60 px-2 py-1 text-xs font-semibold text-info-foreground tabular-nums">
												{Math.floor(segment.startMs / 60_000)}:
												{String(
													Math.floor(segment.startMs / 1000) % 60,
												).padStart(2, "0")}{" "}
												· {sourceLabel[segment.source]}{" "}
												{segment.uncertain && "· Attribution uncertain"}
											</p>
											{segment.gap ? (
												<p className="text-muted-foreground">Capture gap</p>
											) : (
												<>
													<p className="whitespace-pre-wrap break-words">
														{segment.text}
													</p>
													<div className="flex flex-wrap items-center gap-2">
														{askedId && (
															<label className="flex items-center gap-2">
																<input
																	type="checkbox"
																	checked={linked.includes(segment.id)}
																	disabled={
																		!linked.includes(segment.id) &&
																		linked.length >= 20
																	}
																	onChange={(event) =>
																		setLinked(
																			event.target.checked
																				? [...linked, segment.id]
																				: linked.filter(
																						(id) => id !== segment.id,
																					),
																		)
																	}
																/>
																Link to question
															</label>
														)}
														<select
															className={inputClass}
															aria-label="Speaker attribution"
															value={segment.uncertain ? "" : segment.source}
															onChange={(event) => {
																const value = event.target.value;
																void write({
																	action: "attribute",
																	segmentId: segment.id,
																	speaker:
																		value === "candidate" ||
																		value === "panelist" ||
																		value === "shared"
																			? value
																			: null,
																});
															}}
														>
															<option value="">Uncertain or echo</option>
															{Object.entries(sourceLabel).map(
																([value, label]) => (
																	<option key={value} value={value}>
																		{label}
																	</option>
																),
															)}
														</select>
														<Button
															type="button"
															size="sm"
															variant="outline"
															onClick={() =>
																setExcerpt({
																	id: segment.id,
																	text: segment.text.slice(0, 1200),
																})
															}
														>
															Select excerpt
														</Button>
													</div>
													{excerpt?.id === segment.id && (
														<div className="space-y-2">
															<Textarea
																aria-label="Approved excerpt"
																maxLength={1200}
																value={excerpt.text}
																onChange={(event) =>
																	setExcerpt({
																		id: segment.id,
																		text: event.target.value,
																	})
																}
															/>
															<Button
																type="button"
																size="sm"
																disabled={
																	!excerpt.text.trim() ||
																	!segment.text.includes(excerpt.text.trim())
																}
																onClick={() =>
																	void write(
																		{
																			action: "excerpt",
																			segmentId: segment.id,
																			text: excerpt.text,
																		},
																		() => setExcerpt(undefined),
																	)
																}
															>
																Approve excerpt
															</Button>
														</div>
													)}
												</>
											)}
										</li>
									))}
								</ol>
								<div className="flex flex-wrap gap-2">
									{after && (
										<Button
											type="button"
											variant="ghost"
											size="sm"
											onClick={() => {
												setPages((current) => current.slice(0, -1));
												focusField("transcript");
											}}
										>
											Previous page
										</Button>
									)}
									{transcript?.next && (
										<Button
											type="button"
											variant="outline"
											size="sm"
											onClick={() => {
												const next = transcript.next;
												if (next) setPages((current) => [...current, next]);
												focusField("transcript");
											}}
										>
											Next page
										</Button>
									)}
									{askedId && (
										<Button
											type="button"
											size="sm"
											onClick={() =>
												void write(
													{ action: "link", id: askedId, segmentIds: linked },
													() => setAskedId(""),
												)
											}
										>
											Save links to question
										</Button>
									)}
								</div>
							</section>
							<section className={sectionClass}>
								<h3
									id={`${prefix}-selection`}
									tabIndex={-1}
									className="text-base font-semibold tracking-tight"
								>
									Evidence to submit
								</h3>
								{current.selected.length > 0 && (
									<ul className="divide-y rounded-md border px-3">
										{current.selected.map(({ id, content }) => (
											<li
												key={id}
												className="flex min-w-0 flex-wrap items-start justify-between gap-2 py-2 text-sm"
											>
												<p className="min-w-0 flex-1 whitespace-pre-wrap break-words">
													{evidenceLabel(content)}
												</p>
												<Button
													type="button"
													size="sm"
													variant="ghost"
													onClick={() => void write({ action: "remove", id })}
												>
													Remove
												</Button>
											</li>
										))}
									</ul>
								)}
								<FieldLabel htmlFor={`${prefix}-summary`}>
									Evidence summary
								</FieldLabel>
								<Textarea
									id={`${prefix}-summary`}
									maxLength={2000}
									value={summary}
									onChange={(event) => setSummary(event.target.value)}
								/>
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={!summary.trim()}
									onClick={() =>
										void write({ action: "summary", text: summary }, () =>
											setSummary(""),
										)
									}
								>
									Approve summary
								</Button>
								{level === "l1" && (
									<>
										<FieldLabel htmlFor={`${prefix}-topic`}>
											Unresolved L2 topic
										</FieldLabel>
										<Textarea
											id={`${prefix}-topic`}
											maxLength={500}
											value={topic}
											onChange={(event) => setTopic(event.target.value)}
										/>
										<Button
											type="button"
											variant="outline"
											size="sm"
											disabled={!topic.trim()}
											onClick={() =>
												void write({ action: "topic", text: topic }, () =>
													setTopic(""),
												)
											}
										>
											Approve L2 topic
										</Button>
									</>
								)}
								<div className="space-y-3 border-t border-border pt-4">
									<Button
										type="button"
										variant="outline"
										size="sm"
										onClick={() => void readHeads()}
									>
										Load saved code and drawing
									</Button>
									{heads && (
										<>
											<select
												className={inputClass}
												aria-label="Saved workspace revision"
												value={pinKind}
												onChange={(event) =>
													setPinKind(
														event.target.value === "board" ? "board" : "code",
													)
												}
											>
												<option value="code">
													Code ·{" "}
													{heads.code.revisionId
														? `revision ${heads.code.sequence}`
														: "No saved revision"}
												</option>
												<option value="board">
													Drawing ·{" "}
													{heads.board.revisionId
														? `revision ${heads.board.sequence}`
														: "No saved revision"}
												</option>
											</select>
											{pinRevision && (
												<PinnedRevision
													key={pinRevision}
													path={`${roundPath}/evidence/artifacts/${pinKind}/${pinRevision}`}
													content={{
														kind: "artifact",
														artifactKind: pinKind,
														revisionId: pinRevision,
														label: "Preview saved revision",
													}}
												/>
											)}

											<Textarea
												aria-label="Citation label"
												placeholder="What this revision demonstrates"
												maxLength={200}
												value={pinLabel}
												onChange={(event) => setPinLabel(event.target.value)}
											/>
											<Button
												type="button"
												variant="outline"
												size="sm"
												disabled={
													!pinLabel.trim() || !heads[pinKind].revisionId
												}
												onClick={() => {
													const revisionId = heads[pinKind].revisionId;
													if (revisionId)
														void write(
															{
																action: "artifact",
																artifactKind: pinKind,
																revisionId,
																label: pinLabel,
															},
															() => setPinLabel(""),
														);
												}}
											>
												Approve saved revision
											</Button>
										</>
									)}
								</div>
							</section>
						</div>
						<div className="min-w-0 space-y-6 @min-[52rem]/evidence:border-l @min-[52rem]/evidence:border-border @min-[52rem]/evidence:pl-5">
							<section className="min-w-0 space-y-3">
								<h3
									id={`${prefix}-asked`}
									tabIndex={-1}
									className="text-base font-semibold tracking-tight"
								>
									Questions asked
								</h3>
								<label
									className="flex flex-col gap-1 text-sm"
									htmlFor={`${prefix}-question`}
								>
									Saved question
									<select
										id={`${prefix}-question`}
										className={inputClass}
										value={questionId}
										onChange={(event) => {
											const id = event.target.value;
											setQuestionId(id);
											setAskedText(
												availableQuestions.find(
													(question) => question.id === id,
												)?.text ?? "",
											);
										}}
									>
										<option value="">Enter a question manually</option>
										{availableQuestions.map((question) => (
											<option value={question.id} key={question.id}>
												{question.text}
											</option>
										))}
									</select>
								</label>
								<FieldLabel htmlFor={`${prefix}-asked-input`}>
									Question actually asked
								</FieldLabel>
								<Textarea
									id={`${prefix}-asked-input`}
									maxLength={500}
									value={askedText}
									onChange={(event) => setAskedText(event.target.value)}
								/>
								<FieldLabel htmlFor={`${prefix}-notes`}>
									Private question notes
								</FieldLabel>
								<Textarea
									id={`${prefix}-notes`}
									maxLength={2000}
									value={notes}
									onChange={(event) => setNotes(event.target.value)}
								/>
								<fieldset className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
									<legend className="mb-1 text-muted-foreground">
										Skills covered
									</legend>
									{criteria.skills.map((skill) => (
										<label key={skill.id} className="flex items-center gap-2">
											<input
												type="checkbox"
												checked={skills.includes(skill.id)}
												onChange={(event) =>
													setSkills(
														event.target.checked
															? [...skills, skill.id]
															: skills.filter((id) => id !== skill.id),
													)
												}
											/>
											{skill.name}
										</label>
									))}
								</fieldset>
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={!askedText.trim()}
									onClick={() =>
										void write(
											{
												action: "ask",
												text: askedText,
												questionId: questionId || undefined,
												notes: notes.trim() || undefined,
												skillIds: skills,
											},
											() => {
												setQuestionId("");
												setAskedText("");
												setNotes("");
												setSkills([]);
											},
										)
									}
								>
									Mark as asked
								</Button>
								{current.asked.length > 0 && (
									<ol className="list-decimal space-y-2 pl-5 text-sm">
										{current.asked.map((question) => (
											<li key={question.id} className="break-words">
												{question.text}
												{question.notes && (
													<p className="whitespace-pre-wrap text-muted-foreground">
														{question.notes}
													</p>
												)}
												<Button
													type="button"
													variant="ghost"
													size="sm"
													onClick={() => {
														setAskedId(question.id);
														focusField("transcript");
														setLinked(
															question.segmentIds.length
																? question.segmentIds
																: current.transcript
																		.filter(
																			(segment) =>
																				!segment.gap &&
																				segment.endMs >= question.askedMs &&
																				segment.startMs <=
																					question.askedMs + 60_000,
																		)
																		.slice(0, 5)
																		.map(({ id }) => id),
														);
													}}
												>
													Link transcript
												</Button>
											</li>
										))}
									</ol>
								)}
							</section>
							<InterviewAssistance
								headingId={`${prefix}-assistance`}
								path={roundPath}
								staffId={staffId}
								criteria={criteria}
								evidence={current}
								transcript={transcript?.transcript ?? []}
								onApply={(proposal) => {
									switch (proposal.kind) {
										case "feedback":
											if (proposal.skillId)
												onApplyFeedback(proposal.skillId, proposal.text);
											break;
										case "question":
											setSuggested({ id: proposal.id, text: proposal.text });
											setQuestionId(proposal.id);
											setAskedText(proposal.text);
											focusField("asked-input");
											setSkills(proposal.skillId ? [proposal.skillId] : []);
											break;
										case "summary":
											setSummary(proposal.text);
											focusField("summary");
											break;
										case "topic":
											setTopic(proposal.text);
											focusField("topic");
											break;
									}
								}}
							/>
						</div>
					</div>
				</fieldset>
			)}
		</details>
	);
}
