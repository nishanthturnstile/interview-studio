import {
	type Candidate,
	candidatePatchSchema,
	candidateSchema,
} from "@studio/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, ClipboardCheck } from "lucide-react";
import {
	type FormEvent,
	type ReactNode,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { invalidateHrInterviews } from "../interviews/hr-queries";
import { PreparationStatusPanel, usePreparation } from "../preparation/status";
import {
	type DriveRequest,
	DriveRequestError,
	jsonRequest,
	requestMessage,
} from "./api";

export const reviewLabel = {
	draft: "Draft",
	confirmed: "Confirmed",
	duplicate: "Duplicate",
};

function fields(candidate: Candidate) {
	return {
		name: candidate.name,
		email: candidate.email ?? "",
		years: candidate.years?.toString() ?? "",
	};
}

function ReviewDisclosure({
	label,
	children,
}: {
	label: string;
	children: ReactNode;
}) {
	return (
		<Collapsible>
			<CollapsibleTrigger
				render={
					<Button
						size="sm"
						variant="ghost"
						className="group w-full justify-between px-1 text-left"
					/>
				}
			>
				{label}
				<ChevronDown
					aria-hidden="true"
					className="text-muted-foreground group-aria-expanded:rotate-180"
				/>
			</CollapsibleTrigger>
			<CollapsibleContent className="px-1 pt-1 pb-3">
				{children}
			</CollapsibleContent>
		</Collapsible>
	);
}

export function CandidateSourceText({ candidate }: { candidate: Candidate }) {
	const suggestions = candidate.suggestions;
	const fields = [
		["Name", suggestions?.name],
		["Email", suggestions?.email],
		[
			"Experience",
			suggestions?.years != null ? `${suggestions.years} years` : undefined,
		],
	] as const;
	const extracted = fields.filter(([, value]) => Boolean(value));
	if (!extracted.length && !candidate.extractedText) return null;
	return (
		<div className="min-w-0 divide-y border-y">
			{extracted.length > 0 && (
				<ReviewDisclosure label="Extraction suggestions">
					<dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm [overflow-wrap:anywhere]">
						{extracted.map(([label, value]) => (
							<div key={label} className="col-span-2 grid grid-cols-subgrid">
								<dt className="text-muted-foreground">{label}</dt>
								<dd>{value}</dd>
							</div>
						))}
					</dl>
				</ReviewDisclosure>
			)}
			{candidate.extractedText && (
				<ReviewDisclosure label="Extracted text">
					<div className="max-h-60 overflow-y-auto overscroll-contain rounded-md border bg-card px-3 py-2 text-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
						{candidate.extractedText}
					</div>
				</ReviewDisclosure>
			)}
		</div>
	);
}

export function CandidateEditor({
	driveId,
	candidate,
	request,
	onSaved,
	onDirty,
	onPending,
}: {
	driveId: string;
	candidate: Candidate;
	request: DriveRequest;
	onSaved: (row: Candidate) => void;
	onDirty: (key: string, dirty: boolean) => void;
	onPending: (pending: boolean) => void;
}) {
	const id = useId();
	const queryClient = useQueryClient();
	const preparationPath = `/staff/drives/${driveId}/candidates/${candidate.id}/preparation`;
	const preparation = usePreparation(
		preparationPath,
		candidate.reviewState === "draft",
	);
	const original = useRef(candidate.extractedText);
	const { refetch: refreshPreparation } = preparation.query;
	useEffect(() => {
		if (
			candidate.reviewState !== "draft" ||
			original.current === candidate.extractedText
		)
			return;
		original.current = candidate.extractedText;
		void refreshPreparation();
	}, [candidate.extractedText, candidate.reviewState, refreshPreparation]);
	const proposal = preparation.query.data?.proposal;
	const aiValues = proposal?.task === "profile" ? proposal.values : undefined;
	const nameInput = useRef<HTMLInputElement>(null);
	const [draft, setDraft] = useState<ReturnType<typeof fields>>();
	const [revision, setRevision] = useState<number>();
	const [pending, setPending] = useState(false);
	const [notice, setNotice] = useState("");
	const [problem, setProblem] = useState<{
		message: string;
		field?: string;
		current?: Candidate;
		target?: { id: string; revision: number };
	}>();
	const values = draft ?? fields(candidate);
	const dirty = Boolean(draft);
	const hasSavedIdentity = Boolean(candidate.name.trim() && candidate.email);
	useEffect(() => {
		onDirty(candidate.id, dirty);
		return () => onDirty(candidate.id, false);
	}, [candidate.id, dirty, onDirty]);

	function edit(next: ReturnType<typeof fields>) {
		const saved = fields(candidate);
		const changed =
			next.name !== saved.name ||
			next.email !== saved.email ||
			next.years !== saved.years;
		setDraft(changed ? next : undefined);
		setRevision(changed ? (revision ?? candidate.revision) : undefined);
		setProblem(undefined);
		setNotice("");
	}

	async function submit(action: "save" | "confirm" | "duplicate") {
		const path = `/${driveId}/candidates/${candidate.id}`;
		const currentRevision = revision ?? candidate.revision;
		let payload: object = { revision: currentRevision };
		if (action === "save") {
			const input = candidatePatchSchema.safeParse({
				name: values.name,
				email: values.email,
				years: values.years === "" ? null : Number(values.years),
				revision: currentRevision,
			});
			if (!input.success) {
				const field = String(input.error.issues[0]?.path[0]);
				setProblem({
					field,
					message:
						field === "years"
							? "Enter 0 to 80 years with up to one decimal place."
							: field === "email"
								? "Enter a valid email address or clear the field."
								: "Check the candidate name.",
				});
				return;
			}
			payload = input.data;
		}
		if (action === "duplicate") {
			if (!problem?.target) return;
			payload = {
				...payload,
				targetId: problem.target.id,
				targetRevision: problem.target.revision,
			};
		}
		setProblem(undefined);
		setNotice("");
		setPending(true);
		onPending(true);
		try {
			const updated = await request(
				action === "save" ? path : `${path}/${action}`,
				candidateSchema,
				jsonRequest(action === "save" ? "PATCH" : "POST", payload),
			);
			onSaved(updated);
			void invalidateHrInterviews(queryClient);
			setDraft(undefined);
			setRevision(undefined);
			setNotice(
				action === "save"
					? "Candidate saved."
					: action === "confirm"
						? "Candidate confirmed."
						: "Recorded as a duplicate.",
			);
		} catch (error) {
			const data =
				error instanceof DriveRequestError ? error.problem : undefined;
			const current = candidateSchema.safeParse(data?.current);
			const message =
				data?.error === "invalid_input" && action === "confirm"
					? "Save a name and valid email before confirming."
					: requestMessage(error);
			setProblem({
				message,
				field: data?.field,
				current: current.success ? current.data : undefined,
				target: data?.target,
			});
		} finally {
			setPending(false);
			onPending(false);
		}
	}

	const suggestions = candidate.suggestions;
	const canFill =
		suggestions &&
		((!values.name && suggestions.name) ||
			(!values.email && suggestions.email) ||
			(!values.years && suggestions.years != null));
	return (
		<div className="flex min-w-0 flex-col gap-4">
			{candidate.reviewState === "duplicate" ? (
				<p className="flex flex-wrap items-center gap-2 text-sm [overflow-wrap:anywhere]">
					<Badge variant="secondary">Duplicate</Badge> {candidate.name}{" "}
					{candidate.email}
				</p>
			) : (
				<form
					className="flex flex-col gap-3"
					noValidate
					onSubmit={(event: FormEvent) => {
						event.preventDefault();
						void submit("save");
					}}
				>
					<div className="flex flex-wrap items-center justify-between gap-2">
						<h3 className="text-xl leading-tight font-semibold tracking-tight">
							Candidate record
						</h3>
						<Badge
							variant={
								dirty
									? "warning"
									: candidate.reviewState === "confirmed"
										? "success"
										: "secondary"
							}
						>
							{dirty ? "Unsaved changes" : reviewLabel[candidate.reviewState]}
						</Badge>
					</div>
					{candidate.reviewState === "draft" && (
						<div className="rounded-lg bg-info/45 [&>section]:rounded-lg [&>section]:border-info [&>section]:bg-transparent">
							<PreparationStatusPanel
								label="AI candidate suggestions"
								preparation={preparation}
							>
								{aiValues && (
									<ul className="divide-y divide-border">
										{(["name", "email", "years"] as const).map((field) => {
											const proposed = aiValues[field];
											if (proposed == null) return null;
											const label = {
												name: "name",
												email: "email",
												years: "years of experience",
											}[field];
											const current = values[field];
											const matches = current.trim() === String(proposed);
											return (
												<li
													key={field}
													className="grid min-w-0 items-start gap-2 py-2 text-sm @min-[30rem]/candidate:grid-cols-[minmax(0,1fr)_auto]"
												>
													<div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
														<p className="font-semibold capitalize">{label}</p>
														<dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 text-xs leading-normal">
															<dt className="text-muted-foreground">
																In editor
															</dt>
															<dd>{current || "Empty"}</dd>
															<dt className="text-muted-foreground">
																Proposed
															</dt>
															<dd className="font-medium">
																{proposed}
																{field === "years" && " years"}
															</dd>
														</dl>
													</div>
													{matches ? (
														<span className="flex items-center gap-1 text-xs font-medium text-info-foreground">
															<Check aria-hidden="true" className="size-3.5" />{" "}
															Matches editor
														</span>
													) : (
														<Button
															type="button"
															size="sm"
															variant="outline"
															className="h-auto min-h-9 justify-self-start whitespace-normal"
															disabled={pending}
															onClick={() => {
																edit({ ...values, [field]: String(proposed) });
																document
																	.getElementById(`${id}-${field}`)
																	?.focus();
															}}
														>
															Use suggested {label}
														</Button>
													)}
												</li>
											);
										})}
										{Object.values(aiValues).every(
											(value) => value === null,
										) && (
											<li className="py-2 text-sm text-muted-foreground">
												No supported candidate details were found.
											</li>
										)}
									</ul>
								)}
							</PreparationStatusPanel>
						</div>
					)}

					<FieldGroup className="grid gap-3 @min-[23rem]/candidate:grid-cols-[minmax(0,1fr)_9rem]">
						<Field
							className="@min-[23rem]/candidate:col-span-2"
							data-invalid={problem?.field === "name" || undefined}
						>
							<FieldLabel htmlFor={`${id}-name`}>Candidate name</FieldLabel>
							<Input
								ref={nameInput}
								id={`${id}-name`}
								aria-invalid={problem?.field === "name"}
								autoComplete="off"
								maxLength={120}
								disabled={pending}
								value={values.name}
								onChange={(event) =>
									edit({ ...values, name: event.target.value })
								}
							/>
						</Field>
						<Field data-invalid={problem?.field === "email" || undefined}>
							<FieldLabel htmlFor={`${id}-email`}>Candidate email</FieldLabel>
							<Input
								id={`${id}-email`}
								aria-invalid={problem?.field === "email"}
								type="email"
								autoComplete="off"
								maxLength={254}
								disabled={pending}
								value={values.email}
								onChange={(event) =>
									edit({ ...values, email: event.target.value })
								}
							/>
						</Field>
						<Field data-invalid={problem?.field === "years" || undefined}>
							<FieldLabel htmlFor={`${id}-years`}>
								Years of experience
							</FieldLabel>
							<Input
								id={`${id}-years`}
								aria-invalid={problem?.field === "years"}
								type="number"
								min="0"
								max="80"
								step="0.1"
								disabled={pending}
								value={values.years}
								onChange={(event) =>
									edit({ ...values, years: event.target.value })
								}
							/>
						</Field>
					</FieldGroup>

					{canFill && (
						<Button
							type="button"
							size="sm"
							variant="secondary"
							className="self-start"
							disabled={pending}
							onClick={() => {
								edit({
									name: values.name || suggestions.name || "",
									email: values.email || suggestions.email || "",
									years: values.years || suggestions.years?.toString() || "",
								});
								nameInput.current?.focus({ preventScroll: true });
							}}
						>
							<ClipboardCheck data-icon="inline-start" aria-hidden="true" />
							Fill empty fields from suggestions
						</Button>
					)}

					<div className="space-y-2 border-t pt-4">
						{candidate.reviewState === "draft" && (
							<p className="text-sm leading-relaxed text-muted-foreground">
								{dirty
									? "Save your edits before confirming."
									: hasSavedIdentity
										? "Confirm to make this candidate eligible for scheduling."
										: "Save a name and email to confirm this candidate."}
							</p>
						)}
						<div className="flex flex-wrap gap-2">
							<Button
								type="submit"
								size="sm"
								variant={
									!dirty && candidate.reviewState === "draft"
										? "outline"
										: "default"
								}
								disabled={pending || !dirty}
							>
								{candidate.reviewState === "draft"
									? "Save draft"
									: "Save candidate"}
							</Button>
							{candidate.reviewState === "draft" && (
								<Button
									type="button"
									size="sm"
									variant={!dirty && hasSavedIdentity ? "default" : "outline"}
									disabled={pending || dirty || !hasSavedIdentity}
									onClick={() => void submit("confirm")}
								>
									Confirm candidate
								</Button>
							)}
						</div>
					</div>
				</form>
			)}
			{problem && (
				<Alert variant="destructive">
					<AlertTitle>{problem.message}</AlertTitle>
				</Alert>
			)}
			{problem?.current && (
				<Button
					size="sm"
					variant="outline"
					className="self-start"
					onClick={() => {
						if (!problem.current) return;
						onSaved(problem.current);
						setRevision(draft ? problem.current.revision : undefined);
						setProblem(
							problem.target
								? {
										...problem,
										current: undefined,
										message:
											"Review the current candidate before linking the duplicate.",
									}
								: undefined,
						);
					}}
				>
					Use latest candidate revision
				</Button>
			)}
			{problem?.target &&
				!problem.current &&
				!dirty &&
				candidate.reviewState === "draft" && (
					<Button
						size="sm"
						variant="outline"
						className="self-start"
						disabled={pending}
						onClick={() => void submit("duplicate")}
					>
						Link to confirmed candidate as duplicate
					</Button>
				)}
			{notice && (
				<p role="status" className="text-sm">
					{notice}
				</p>
			)}
		</div>
	);
}
