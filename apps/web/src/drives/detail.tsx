import {
	canViewDrives,
	type DriveOverview,
	driveOverviewSchema,
	type SkillSet,
} from "@studio/contracts";
import { useQueryClient } from "@tanstack/react-query";
import {
	getRouteApi,
	Link,
	Navigate,
	useBlocker,
	useLocation,
} from "@tanstack/react-router";
import {
	ArrowDownRight,
	ChevronLeft,
	ClipboardCheck,
	FileStack,
	FileText,
	ListChecks,
} from "lucide-react";
import {
	type MouseEvent,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { invalidateHrInterviews } from "../interviews/hr-queries";
import { PreparationStatusPanel, usePreparation } from "../preparation/status";
import { requestMessage, useDriveRequest } from "./api";
import { Intake } from "./intake";
import { Skills } from "./skills";

function goToDriveSection(
	event: MouseEvent<HTMLAnchorElement>,
	target: string,
) {
	if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
	const section = document.getElementById(target);
	if (!section) return;
	event.preventDefault();
	section.focus({ preventScroll: true });
	section.scrollIntoView({ block: "start" });
}

function DriveDetail({ driveId, hr }: { driveId: string; hr: boolean }) {
	const request = useDriveRequest();
	const client = useQueryClient();
	const [overview, setOverview] = useState<DriveOverview>();
	const [error, setError] = useState("");
	const fragment = useLocation({ select: (location) => location.hash });
	const skillsHeading = useRef<HTMLHeadingElement>(null);
	const skillsPreparation = usePreparation(
		`/staff/drives/${driveId}/preparation/skills`,
		hr,
	);
	const skillsProposal = skillsPreparation.query.isError
		? undefined
		: skillsPreparation.query.data?.proposal;

	const loaded = Boolean(overview);
	useEffect(() => {
		if (fragment !== "scorecard-skills" || !loaded) return;
		skillsHeading.current?.focus({ preventScroll: true });
		skillsHeading.current?.scrollIntoView({ block: "start" });
	}, [fragment, loaded]);
	const dirty = useRef(new Set<string>());
	const onDirty = useCallback((key: string, value: boolean) => {
		if (value) dirty.current.add(key);
		else dirty.current.delete(key);
	}, []);
	const blocker = useBlocker({
		shouldBlockFn: () => dirty.current.size > 0,
		enableBeforeUnload: () => dirty.current.size > 0,
		withResolver: true,
	});
	const sequence = useRef(0);
	const load = useCallback(
		async (signal?: AbortSignal) => {
			const attempt = ++sequence.current;
			try {
				const next = await request(`/${driveId}`, driveOverviewSchema, {
					signal,
				});
				if (attempt !== sequence.current) return;
				setOverview((current) => ({
					...next,
					skills: next.skills.map(
						(round) =>
							current?.skills.find(
								(set) =>
									set.round === round.round && set.revision >= round.revision,
							) ?? round,
					),
				}));
				setError("");
			} catch (error) {
				if (!signal?.aborted && attempt === sequence.current)
					setError(requestMessage(error));
			}
		},
		[driveId, request],
	);
	useEffect(() => {
		const controller = new AbortController();
		void load(controller.signal);
		return () => controller.abort();
	}, [load]);
	const refresh = useCallback(() => {
		void load();
		void client.invalidateQueries({
			queryKey: ["preparation", `/staff/drives/${driveId}/preparation/skills`],
		});
	}, [client, driveId, load]);

	const saveSkills = useCallback(
		(set: SkillSet) => {
			setOverview(
				(current) =>
					current && {
						...current,
						skills: current.skills.map((round) =>
							round.round === set.round ? set : round,
						),
					},
			);
			void invalidateHrInterviews(client);
		},
		[client],
	);

	const counts = overview?.counts;
	const draftCount = counts?.drafts ?? 0;
	const duplicateCount = counts?.duplicates ?? 0;
	const draftLabel = `${draftCount} ${draftCount === 1 ? "draft" : "drafts"}`;
	const duplicateLabel = `${duplicateCount} ${duplicateCount === 1 ? "duplicate" : "duplicates"}`;
	const skillsReviewed =
		overview?.skills.filter((set) => set.reviewedAt).length ?? 0;
	const nextTask = counts?.drafts
		? { label: "Review candidate drafts", target: "candidate-review" }
		: !counts?.resumes
			? { label: "Add candidate resumes", target: "resume-intake" }
			: skillsReviewed !== overview?.skills.length
				? { label: "Review scorecard criteria", target: "scorecard-skills" }
				: { label: "Open candidate review", target: "candidate-review" };
	const readyToSchedule = Boolean(
		counts?.confirmed &&
			!counts.drafts &&
			overview?.skills.length &&
			skillsReviewed === overview.skills.length,
	);
	const driveSteps = [
		{
			target: "job-description",
			label: "Role brief",
			description: "Source for skill suggestions",
			icon: FileText,
		},
		{
			target: "resume-intake",
			label: "Add resumes",
			description: `${counts?.resumes ?? 0} in this drive`,
			icon: FileStack,
		},
		{
			target: "candidate-review",
			label: "Review candidates",
			description: `${draftLabel} · ${counts?.confirmed ?? 0} confirmed${duplicateCount ? ` · ${duplicateLabel}` : ""}`,
			icon: ClipboardCheck,
		},
		{
			target: "scorecard-skills",
			label: "Approve criteria",
			description: `${skillsReviewed} of ${overview?.skills.length ?? 2} rounds reviewed`,
			icon: ListChecks,
		},
	];

	return (
		<section className="@container/drive mx-auto flex w-full min-w-0 max-w-[90rem] flex-col gap-6 px-4 py-4 sm:gap-7 sm:px-7 sm:py-6 xl:px-9">
			<Link
				to="/staff/drives"
				className={buttonVariants({
					variant: "ghost",
					size: "sm",
					className: "-ml-2.5 self-start text-muted-foreground",
				})}
			>
				<ChevronLeft aria-hidden="true" />
				Drives
			</Link>
			{error && (
				<Alert variant="destructive">
					<AlertTitle>{error}</AlertTitle>
					<Button variant="outline" size="sm" onClick={refresh}>
						Try again
					</Button>
				</Alert>
			)}
			{!error && !overview && (
				<p role="status" className="text-muted-foreground">
					Loading drive…
				</p>
			)}
			{overview && (
				<>
					<header className="overflow-hidden rounded-xl border bg-card">
						<div className="flex min-w-0 flex-col items-start justify-between gap-4 px-5 py-5 sm:px-6 sm:py-6 @min-[39rem]/drive:flex-row @min-[39rem]/drive:items-center">
							<div className="min-w-0">
								<h1 className="font-display text-3xl leading-tight text-balance tracking-tight [overflow-wrap:anywhere] sm:text-4xl">
									{overview.name}
								</h1>
								{hr ? (
									<p className="mt-2 max-w-[55ch] text-sm leading-relaxed text-muted-foreground">
										Prepare role criteria and confirm candidates before
										scheduling their interviews.
									</p>
								) : (
									counts && (
										<p className="mt-2 text-sm text-muted-foreground tabular-nums">
											{counts.confirmed} confirmed · {draftLabel} ·{" "}
											{counts.resumes}{" "}
											{counts.resumes === 1 ? "resume" : "resumes"} ·{" "}
											{duplicateLabel}
										</p>
									)
								)}
							</div>
							{hr &&
								(readyToSchedule ? (
									<Link
										to="/staff/interviews"
										search={{ driveId }}
										className={buttonVariants()}
									>
										Schedule interviews
									</Link>
								) : (
									<a
										href={`#${nextTask.target}`}
										onClick={(event) =>
											goToDriveSection(event, nextTask.target)
										}
										className={buttonVariants({
											className: "h-auto min-h-11 whitespace-normal text-left",
										})}
									>
										{nextTask.label}
										<ArrowDownRight aria-hidden="true" />
									</a>
								))}
						</div>
						{hr && (
							<nav
								aria-label="Drive workflow"
								className="grid grid-cols-2 gap-px border-t bg-border @min-[50rem]/drive:grid-cols-4"
							>
								{driveSteps.map(
									({ target, label, description, icon: Icon }) => (
										<a
											key={target}
											href={`#${target}`}
											onClick={(event) => goToDriveSection(event, target)}
											className="group flex min-w-0 items-start gap-2 bg-muted px-3 py-3 text-left hover:bg-card focus-visible:relative focus-visible:z-10 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:gap-3 sm:px-5"
										>
											<Icon
												aria-hidden="true"
												className="mt-0.5 size-4 shrink-0 text-muted-foreground group-hover:text-primary"
											/>
											<span className="min-w-0 space-y-1 leading-snug">
												<span className="block text-sm font-semibold">
													{label}
												</span>
												<span className="block text-xs text-muted-foreground tabular-nums">
													{description}
												</span>
											</span>
										</a>
									),
								)}
							</nav>
						)}
					</header>
					{hr && (
						<Intake
							driveId={driveId}
							request={request}
							onOverviewChange={refresh}
							onDirty={onDirty}
						/>
					)}
					<section
						className="flex min-w-0 flex-col gap-4 border-t pt-6"
						aria-labelledby="scorecard-skills"
					>
						<div className="grid min-w-0 items-start gap-3 @min-[55rem]/drive:grid-cols-[minmax(16rem,.8fr)_minmax(0,1fr)] @min-[55rem]/drive:gap-6">
							<div className="min-w-0">
								<h2
									id="scorecard-skills"
									ref={skillsHeading}
									tabIndex={-1}
									className="scroll-mt-6 text-2xl leading-tight font-semibold tracking-tight"
								>
									Scorecard skills
								</h2>
								<p className="mt-1 max-w-[52ch] text-sm leading-relaxed text-muted-foreground">
									{hr
										? "Save and review the skills panelists will assess in each round."
										: "The approved skills panelists use in each round."}
								</p>
							</div>
							{hr && (
								<div className="rounded-lg bg-info/40 [&>section]:border-info [&>section]:bg-transparent">
									<PreparationStatusPanel
										label="AI skill suggestions"
										preparation={skillsPreparation}
									/>
								</div>
							)}
						</div>
						<div className="grid gap-4 @min-[45rem]/drive:grid-cols-2">
							{overview.skills.map((set) => (
								<Skills
									key={set.round}
									driveId={driveId}
									set={set}
									suggestions={
										skillsProposal?.task === "skills"
											? skillsProposal[set.round]
											: undefined
									}
									hr={hr}
									request={request}
									onSaved={saveSkills}
									onDirty={onDirty}
								/>
							))}
						</div>
					</section>
				</>
			)}
			{blocker.status === "blocked" && (
				<Dialog
					open
					onOpenChange={(open) => {
						if (!open) blocker.reset();
					}}
				>
					<DialogContent>
						<DialogHeader>
							<DialogTitle>Leave this drive?</DialogTitle>
							<DialogDescription>
								You have unsaved changes in this drive.
							</DialogDescription>
						</DialogHeader>
						<DialogFooter>
							<Button variant="outline" onClick={blocker.reset}>
								Keep editing
							</Button>
							<Button variant="destructive" onClick={blocker.proceed}>
								Discard edits
							</Button>
						</DialogFooter>
					</DialogContent>
				</Dialog>
			)}
		</section>
	);
}

export function StaffDriveDetail() {
	const { id, role } = getRouteApi("/staff").useLoaderData();
	const { driveId } = getRouteApi("/staff/drives/$driveId").useParams();
	if (!canViewDrives(role)) return <Navigate to="/staff" replace />;
	return (
		<DriveDetail
			key={`${id}:${role}:${driveId}`}
			driveId={driveId}
			hr={role === "hr"}
		/>
	);
}
