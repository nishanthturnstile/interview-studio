import {
	type ArtifactKind,
	type CandidateInterview,
	candidateInterviewSchema,
	confirmInterviewProfileSchema,
	interviewChallengeSchema,
	interviewCompleteSchema,
	interviewResultSchema,
	type WorkspaceHeadIds,
} from "@studio/contracts";
import { getRouteApi, Link } from "@tanstack/react-router";
import { cn } from "cn";
import {
	ArrowLeft,
	CalendarDays,
	Check,
	CircleCheck,
	CircleDot,
	Clock3,
	Mail,
	PanelsTopLeft,
	Video,
} from "lucide-react";
import {
	type FormEvent,
	type ReactNode,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import type { z } from "zod";
import { ThemeButton } from "@/components/theme-button";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
	Field,
	FieldDescription,
	FieldGroup,
	FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
	InterviewRequestError,
	interviewRequest,
	useInterviewPoll,
} from "./api";
import { isTransientWorkspaceError } from "./artifact-queue";
import { CapturePanel } from "./capture-panel";
import {
	InterviewAlert,
	InterviewLoading,
	MeetingDetails,
	scheduleLabel,
} from "./display";
import { EndInterviewDialog } from "./end-dialog";
import {
	forgetInvitationFragment,
	invitationFragment,
} from "./invitation-fragment";
import { useWorkspace } from "./use-workspace";
import { artifactLabel, WorkspaceFlushError } from "./workspace-client";
import { WorkspaceTools } from "./workspace-tools";

function CandidateShell({
	children,
	wide = false,
}: {
	children: ReactNode;
	wide?: boolean;
}) {
	return (
		<>
			<header className="border-b bg-card">
				<div className="mx-auto flex min-h-16 max-w-[86rem] items-center justify-between gap-4 px-4 sm:px-8">
					<span className="flex items-center gap-2 font-semibold tracking-tight">
						<span className="grid size-8 place-items-center rounded-lg bg-accent text-accent-foreground">
							<PanelsTopLeft className="size-4" aria-hidden="true" />
						</span>
						Interview Studio
					</span>
					<ThemeButton />
				</div>
			</header>
			<main
				className={cn(
					"mx-auto flex w-full min-w-0 flex-col gap-6 px-4 py-6 sm:px-8 sm:py-9",
					wide ? "max-w-[86rem]" : "max-w-[49rem]",
				)}
			>
				{children}
			</main>
		</>
	);
}

const entrySteps = [
	"Verify email",
	"Confirm details",
	"Join interview",
] as const;

function CandidateSteps({ step }: { step: number }) {
	return (
		<ol
			aria-label="Interview check-in"
			className="grid grid-cols-3 gap-x-2 border-b pb-3 text-xs leading-snug sm:gap-x-4 sm:text-sm"
		>
			{entrySteps.map((label, index) => (
				<li
					key={label}
					aria-current={step === index ? "step" : undefined}
					className={cn(
						"flex min-w-0 items-start gap-1.5 sm:gap-2",
						step === index
							? "font-semibold text-info-foreground"
							: "text-muted-foreground",
					)}
				>
					{index < step ? (
						<Check
							className="size-3.5 shrink-0 text-success-foreground sm:size-4"
							aria-hidden="true"
						/>
					) : index === step ? (
						<CircleDot
							className="size-3.5 shrink-0 sm:size-4"
							aria-hidden="true"
						/>
					) : (
						<span
							className="mt-0.5 size-3 shrink-0 rounded-full border border-input sm:size-3.5"
							aria-hidden="true"
						/>
					)}
					<span>{label}</span>
				</li>
			))}
		</ol>
	);
}

function CandidateCard({
	title,
	description,
	children,
	icon: Icon = Video,
	focusTitle = false,
	step,
}: {
	title: string;
	description: string;
	children?: ReactNode;
	icon?: typeof Video;
	focusTitle?: boolean;
	step?: number;
}) {
	const heading = useRef<HTMLHeadingElement>(null);
	const headingId = useId();
	useEffect(() => {
		if (focusTitle) heading.current?.focus();
	}, [focusTitle]);
	return (
		<section
			aria-labelledby={headingId}
			className="min-w-0 rounded-2xl border bg-card px-5 py-5 sm:px-9 sm:py-8"
		>
			{step !== undefined && <CandidateSteps step={step} />}
			<div
				className={cn(
					"mt-5 flex flex-col gap-4 sm:gap-5",
					step === undefined && "mt-0",
				)}
			>
				<Icon
					className={cn(
						"size-7 shrink-0",
						step === undefined ? "text-primary" : "text-info-foreground",
					)}
					aria-hidden="true"
				/>
				<div className="space-y-2">
					<h1
						id={headingId}
						ref={heading}
						tabIndex={focusTitle ? -1 : undefined}
						className="text-2xl font-semibold tracking-tight sm:text-3xl"
					>
						{title}
					</h1>
					<p className="max-w-[56ch] text-sm leading-relaxed text-muted-foreground sm:text-base">
						{description}
					</p>
				</div>
			</div>
			{children && (
				<div className="mt-6 flex min-w-0 flex-col gap-4 sm:mt-7">
					{children}
				</div>
			)}
		</section>
	);
}

function CandidateMeeting({ round }: { round: CandidateInterview }) {
	const titleId = useId();
	return (
		<section aria-labelledby={titleId} className="flex min-w-0 flex-col gap-3">
			<div className="space-y-2">
				<h2 id={titleId} className="text-base font-semibold">
					{round.level.toUpperCase()} interview
				</h2>
				<div className="flex items-start gap-2.5 text-sm text-muted-foreground">
					<CalendarDays className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
					<div className="min-w-0 space-y-1">
						<p className="wrap-anywhere tabular-nums">
							{scheduleLabel(round.start, round.end, round.timeZone)}
						</p>
						<p>{round.duration} minutes</p>
					</div>
				</div>
			</div>
			<MeetingDetails meeting={round.meeting} />
		</section>
	);
}

const joinRoute = getRouteApi("/join/$invitationId");

export function JoinInterview() {
	const { invitationId } = joinRoute.useParams();
	const [secret, setSecret] = useState(() => invitationFragment(invitationId));
	const [joining, setJoining] = useState(false);
	useEffect(() => {
		const refresh = () => setSecret(invitationFragment(invitationId));
		refresh();
		window.addEventListener("hashchange", refresh);
		return () => window.removeEventListener("hashchange", refresh);
	}, [invitationId]);
	return (
		<CandidateShell>
			{joining && secret ? (
				<MailboxForm
					key={invitationId}
					id={invitationId}
					secret={secret}
					onBack={() => setJoining(false)}
				/>
			) : (
				<CandidateCard
					title="Join an interview"
					step={0}
					description="Use the email address on your invitation to check in."
				>
					<div className="flex flex-col gap-2 sm:flex-row">
						<Button onClick={() => setJoining(true)} disabled={!secret}>
							Join as candidate
						</Button>
						<Link
							to="/staff/my-interviews/invitations/$invitationId"
							params={{ invitationId }}
							className={buttonVariants({ variant: "outline" })}
						>
							Staff sign-in
						</Link>
					</div>
					{!secret && (
						<p className="text-sm text-muted-foreground">
							Reopen the full Studio link from your invitation to join as a
							candidate.
						</p>
					)}
				</CandidateCard>
			)}
		</CandidateShell>
	);
}

type Challenge = z.infer<typeof interviewChallengeSchema>;
function MailboxForm({
	id,
	secret,
	onBack,
}: {
	id: string;
	secret: string;
	onBack: () => void;
}) {
	const navigate = joinRoute.useNavigate();
	const emailId = useId();
	const codeId = useId();
	const codeInput = useRef<HTMLInputElement>(null);
	const [email, setEmail] = useState("");
	const [code, setCode] = useState("");
	const [challenge, setChallenge] = useState<Challenge>();
	const [error, setError] = useState<unknown>();
	const [busy, setBusy] = useState(false);
	const [now, setNow] = useState(Date.now);
	const [retryAt, setRetryAt] = useState(0);
	const resendAt = Math.max(
		challenge ? Date.parse(challenge.resendAt) : 0,
		retryAt,
	);
	const remaining = Math.max(0, Math.ceil((resendAt - now) / 1_000));
	useEffect(() => {
		if (Date.now() >= resendAt) return;
		const timer = window.setInterval(() => {
			const current = Date.now();
			setNow(current);
			if (current >= resendAt) window.clearInterval(timer);
		}, 1_000);
		return () => window.clearInterval(timer);
	}, [resendAt]);
	useEffect(() => {
		if (challenge && !busy) codeInput.current?.focus();
	}, [challenge, busy]);
	async function send() {
		const next = await interviewRequest(
			`/interviews/invitations/${id}/code`,
			interviewChallengeSchema,
			{ data: { email, secret } },
		);
		setNow(Date.now());
		setCode("");
		setChallenge(next);
	}
	async function run(action: () => Promise<void>) {
		if (busy) return;
		setError(undefined);
		setBusy(true);
		try {
			await action();
		} catch (error) {
			setError(error);
			if (error instanceof InterviewRequestError && error.problem?.retryAfter) {
				setNow(Date.now());
				setRetryAt(Date.now() + error.problem.retryAfter * 1_000);
			}
		} finally {
			setBusy(false);
		}
	}
	async function verify() {
		const { id: roundId } = await interviewRequest(
			`/interviews/invitations/${id}/verify`,
			interviewResultSchema,
			{
				data: { challengeId: challenge?.challengeId, email, secret, code },
			},
		);
		forgetInvitationFragment();
		await navigate({
			to: "/interview/$roundId",
			params: { roundId },
			replace: true,
		});
	}
	return (
		<CandidateCard
			title={challenge ? "Enter your email code" : "Verify your email"}
			step={0}
			description={
				challenge
					? "Enter the six-digit code sent to your invited email address."
					: "Use the same email address where you received the interview invitation."
			}
			icon={Mail}
		>
			<form
				className="flex flex-col gap-4"
				onSubmit={(event) => {
					event.preventDefault();
					void run(challenge ? verify : send);
				}}
			>
				<FieldGroup>
					{challenge ? (
						<Field>
							<FieldLabel htmlFor={codeId}>Verification code</FieldLabel>
							<Input
								id={codeId}
								disabled={busy}
								ref={codeInput}
								required
								value={code}
								onChange={(event) =>
									setCode(event.target.value.replace(/\D/g, "").slice(0, 6))
								}
								inputMode="numeric"
								autoComplete="one-time-code"
								pattern="[0-9]{6}"
								maxLength={6}
								className="font-mono tracking-widest"
							/>
							<FieldDescription className="[overflow-wrap:anywhere]">
								{email}
							</FieldDescription>
						</Field>
					) : (
						<Field>
							<FieldLabel htmlFor={emailId}>Invited email</FieldLabel>
							<Input
								id={emailId}
								disabled={busy}
								type="email"
								autoComplete="email"
								value={email}
								onChange={(event) => setEmail(event.target.value)}
								required
								maxLength={254}
							/>
						</Field>
					)}
				</FieldGroup>
				{error !== undefined && <InterviewAlert error={error} />}
				<Button type="submit" disabled={busy || (!challenge && remaining > 0)}>
					{busy ? "Please wait…" : challenge ? "Verify code" : "Send code"}
				</Button>
				{challenge && (
					<Button
						type="button"
						variant="outline"
						disabled={busy || remaining > 0}
						onClick={() => void run(send)}
					>
						{remaining ? `Resend code in ${remaining}s` : "Resend code"}
					</Button>
				)}
				<Button
					variant="ghost"
					className="self-start"
					type="button"
					disabled={busy}
					onClick={() => {
						if (challenge) {
							setChallenge(undefined);
							setError(undefined);
						} else onBack();
					}}
				>
					<ArrowLeft data-icon="inline-start" />
					{challenge ? "Change email" : "Back"}
				</Button>
			</form>
		</CandidateCard>
	);
}

function ProfileForm({
	round,
	onConfirmed,
}: {
	round: CandidateInterview;
	onConfirmed: () => void;
}) {
	const id = useId();
	const [name, setName] = useState(round.candidate.name);
	const [experience, setExperience] = useState(
		round.candidate.years?.toString() ?? "",
	);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<unknown>();
	async function save(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		const profile = confirmInterviewProfileSchema.safeParse({
			name,
			years: experience === "" ? null : Number(experience),
		});
		if (!profile.success) {
			setError(new InterviewRequestError(400, { error: "invalid_input" }));
			return;
		}
		setBusy(true);
		try {
			await interviewRequest(
				`/interviews/rounds/${round.id}/profile`,
				candidateInterviewSchema,
				{ data: profile.data },
			);
			onConfirmed();
		} catch (error) {
			setError(error);
		} finally {
			setBusy(false);
		}
	}
	return (
		<CandidateCard
			title="Confirm your details"
			step={1}
			description="Check your name and experience before you enter the waiting room."
			icon={CircleCheck}
		>
			<form onSubmit={save} className="flex flex-col gap-4">
				<fieldset disabled={busy}>
					<FieldGroup>
						<Field>
							<FieldLabel htmlFor={`${id}-name`}>Full name</FieldLabel>
							<Input
								id={`${id}-name`}
								autoComplete="name"
								value={name}
								onChange={(event) => setName(event.target.value)}
								required
								maxLength={120}
							/>
						</Field>
						<Field>
							<FieldLabel htmlFor={`${id}-experience`}>
								Years of experience
							</FieldLabel>
							<Input
								id={`${id}-experience`}
								type="number"
								step={0.1}
								min={0}
								max={80}
								value={experience}
								onChange={(event) => setExperience(event.target.value)}
							/>
							<FieldDescription>Leave blank if unknown.</FieldDescription>
						</Field>
					</FieldGroup>
				</fieldset>
				{error !== undefined && <InterviewAlert error={error} />}
				<Button type="submit" disabled={busy}>
					{busy ? "Joining…" : "Confirm and join"}
				</Button>
			</form>
		</CandidateCard>
	);
}

const candidateRoute = getRouteApi("/interview/$roundId");

export function CandidateRound() {
	const { roundId } = candidateRoute.useParams();
	return <CandidateAttempt key={roundId} roundId={roundId} />;
}

function CandidateAttempt({ roundId }: { roundId: string }) {
	const [kind, setKind] = useState<ArtifactKind>("code");
	const [reviewUnfinished, setReviewUnfinished] = useState(false);
	const [finished, setFinished] = useState(false);
	const [confirming, setConfirming] = useState(false);
	const [busy, setBusy] = useState(false);
	const [preparing, setPreparing] = useState(false);
	const [commandError, setCommandError] = useState<unknown>();
	const [endCommand, setEndCommand] = useState<{
		binding: string;
		data: {
			revision: number;
			commandId: string;
			expectedHeads: WorkspaceHeadIds;
		};
	}>();
	const [refresh, setRefresh] = useState(0);
	const prepareGeneration = useRef(0);
	const liveHeading = useRef<HTMLHeadingElement>(null);
	const workspaceStarted = useRef(false);
	const path = `/interviews/rounds/${roundId}`;
	const resource = useInterviewPoll(
		finished ? null : path,
		candidateInterviewSchema,
		{ candidate: true, refresh },
	);
	const round = resource?.data;
	const active =
		round?.state === "active" &&
		round.confirmed &&
		!finished &&
		!resource?.terminal;
	if (active) workspaceStarted.current = true;
	const workspace = useWorkspace(
		workspaceStarted.current && !finished ? path : null,
	);
	useEffect(() => {
		if (active) liveHeading.current?.focus({ preventScroll: true });
	}, [active]);

	function openEnd(open: boolean) {
		setConfirming(open);
		workspace.client?.freeze(open);
		setCommandError(undefined);
		setEndCommand(undefined);
		if (open) void prepareEnd();
		else {
			prepareGeneration.current++;
			setPreparing(false);
		}
	}
	async function prepareEnd() {
		if (!round || !workspace.client) return;
		const generation = ++prepareGeneration.current;
		setEndCommand(undefined);
		setCommandError(undefined);
		setPreparing(true);
		try {
			const { binding, expectedHeads } = await workspace.client.prepareClose();
			if (generation === prepareGeneration.current) {
				setEndCommand({
					binding,
					data: {
						commandId: crypto.randomUUID(),
						revision: round.revision,
						expectedHeads,
					},
				});
			}
		} catch (error) {
			if (generation === prepareGeneration.current) setCommandError(error);
		} finally {
			if (generation === prepareGeneration.current) setPreparing(false);
		}
	}
	async function end() {
		if (!endCommand || busy) return;
		setBusy(true);
		setCommandError(undefined);
		try {
			const send = () =>
				interviewRequest(`${path}/end`, interviewCompleteSchema, endCommand);
			try {
				await send();
			} catch (error) {
				if (!isTransientWorkspaceError(error)) throw error;
				await send();
			}
			setFinished(true);
		} catch (error) {
			const kind =
				error instanceof InterviewRequestError &&
				error.problem?.error === "workspace_conflict"
					? error.problem.kind
					: undefined;
			setCommandError(kind ? new WorkspaceFlushError(kind, error) : error);
			workspace.client?.terminateIfDenied(error);
			if (
				error instanceof InterviewRequestError &&
				[404, 409].includes(error.status)
			) {
				setEndCommand(undefined);
				setRefresh((value) => value + 1);
			}
		} finally {
			setBusy(false);
		}
	}
	const terminal = workspace.view.terminal;
	const replaced =
		(terminal instanceof InterviewRequestError &&
			terminal.problem?.error === "workspace_binding_changed") ||
		(workspaceStarted.current && round?.state === "active" && !round.confirmed);
	const unavailable = finished || resource?.terminal || terminal;
	return (
		<CandidateShell wide={active && !unavailable}>
			{replaced ? (
				<CandidateCard
					title="Your interview session changed"
					focusTitle
					description="Reload this page to continue with the current session."
				>
					<Button onClick={() => window.location.reload()}>Reload page</Button>
				</CandidateCard>
			) : unavailable ? (
				<CandidateCard
					title="Interview ended or unavailable"
					focusTitle
					description="You can close this tab. Contact your interview coordinator if you need help."
					icon={CircleCheck}
				/>
			) : !round ? (
				resource?.error !== undefined ? (
					<InterviewAlert error={resource.error} />
				) : (
					<InterviewLoading />
				)
			) : !round.confirmed ? (
				<ProfileForm
					key={round.id}
					round={round}
					onConfirmed={() => setRefresh((value) => value + 1)}
				/>
			) : active ? (
				<>
					<header className="flex flex-wrap items-start justify-between gap-4 border-b pb-4 sm:pb-5">
						<div className="min-w-0 space-y-2">
							<div className="flex flex-wrap items-center gap-x-3 gap-y-2">
								<h1
									ref={liveHeading}
									tabIndex={-1}
									className="text-2xl font-semibold tracking-tight outline-none sm:text-[2rem]"
								>
									Interview in progress
								</h1>
								<Badge variant="success">Active</Badge>
							</div>
							<p className="max-w-[61ch] text-sm text-muted-foreground sm:text-base">
								Use the meeting details to join your panelist. Keep Studio open
								for shared work.
							</p>
						</div>
						<EndInterviewDialog
							open={confirming}
							setOpen={openEnd}
							pending={busy}
							preparing={preparing}
							ready={Boolean(endCommand)}
							triggerDisabled={!workspace.client}
							error={
								commandError instanceof WorkspaceFlushError
									? commandError.problem
									: commandError
							}
							onRetryPrepare={() => void prepareEnd()}
							actions={
								commandError instanceof WorkspaceFlushError && (
									<Button
										variant="outline"
										onClick={() => {
											setKind(commandError.kind);
											setReviewUnfinished(commandError.kind === "board");
											openEnd(false);
											requestAnimationFrame(() => {
												document
													.querySelector<HTMLElement>(
														'[data-interview-workspace] [role="tab"][aria-selected="true"]',
													)
													?.focus();
											});
										}}
									>
										Review {artifactLabel[commandError.kind]}
									</Button>
								)
							}
							onEnd={() => void end()}
							candidate
						/>
					</header>
					{resource?.error !== undefined && (
						<InterviewAlert error={resource.error} />
					)}
					<div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(16.5rem,19rem)]">
						<aside
							aria-label="Interview session"
							className="min-w-0 self-start overflow-hidden rounded-xl border bg-card lg:col-start-2 lg:row-start-1"
						>
							<div className="px-4 py-4">
								<CandidateMeeting round={round} />
							</div>
							<CapturePanel key={roundId} path={path} compact />
						</aside>
						<div className="min-w-0 lg:col-start-1 lg:row-start-1">
							{workspace.client ? (
								<WorkspaceTools
									client={workspace.client}
									view={workspace.view}
									candidate
									frozen={confirming}
									kind={kind}
									onKindChange={(kind) => {
										setKind(kind);
										setReviewUnfinished(false);
									}}
									reviewUnfinished={reviewUnfinished}
								/>
							) : (
								<InterviewLoading />
							)}
						</div>
					</div>
				</>
			) : (
				<CandidateCard
					title="You’re in the waiting room"
					description="Keep this tab open. Your panelist will see that you’ve arrived and can start the round."
					icon={Clock3}
					step={2}
				>
					<div
						className="flex min-w-0 items-center gap-2 text-sm font-medium text-info-foreground"
						role="status"
					>
						<span
							className="size-2 shrink-0 rounded-full bg-info-foreground"
							aria-hidden="true"
						/>
						Waiting for panelist
					</div>
					{resource?.error !== undefined && (
						<InterviewAlert error={resource.error} />
					)}
					<div className="border-t pt-4">
						<CandidateMeeting round={round} />
					</div>
				</CandidateCard>
			)}
		</CandidateShell>
	);
}
