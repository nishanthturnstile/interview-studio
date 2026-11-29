import {
	type CodeRunOutput,
	type CodeRunRequest,
	type CodeRunSummary,
	codeInputLimit,
	codeLanguages,
	codeRunPending,
	codeRunRequestSchema,
} from "@studio/contracts";
import { ChevronDown, Play, Terminal, TextCursorInput } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { InterviewRequestError } from "./api";
import { InterviewAlert } from "./display";
import type { WorkspaceClient } from "./workspace-client";

export type WorkspaceExecution = {
	client: WorkspaceClient;
	enabled: boolean;
	latest?: CodeRunSummary;
};
type Program = Pick<CodeRunRequest, "language" | "source">;

const messages = {
	queued: "Queued",
	running: "Running",
	succeeded: "Completed",
	compile_error: "Compilation failed",
	runtime_error: "Program failed",
	timed_out: "Time limit exceeded",
	limit_exceeded: "Resource limit exceeded",
	interrupted: "Run interrupted",
} satisfies Record<CodeRunSummary["state"], string>;

export function WorkspaceCodeRun({
	execution,
	program,
	readOnly,
	children,
}: {
	execution?: WorkspaceExecution;
	program: Program;
	readOnly: boolean;
	children: (slots: {
		actions?: ReactNode;
		input?: ReactNode;
		output?: ReactNode;
	}) => ReactNode;
}) {
	const [input, setInput] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<unknown>();
	const [retry, setRetry] = useState<CodeRunRequest>();
	const consoleRegion = useRef<HTMLElement>(null);
	const latest = execution?.latest;
	const enabled = !readOnly && execution?.enabled === true;
	const available = execution?.enabled === true;
	const busy = submitting || codeRunPending(latest?.state);

	async function submit(command: CodeRunRequest) {
		if (busy || !enabled || !execution) return;
		const consolePanel = consoleRegion.current;
		if (consolePanel) {
			const bounds = consolePanel.getBoundingClientRect();
			if (bounds.top < 0 || bounds.bottom > window.innerHeight) {
				consolePanel.scrollIntoView({ block: "start" });
				consolePanel.focus({ preventScroll: true });
			}
		}
		const parsed = codeRunRequestSchema.safeParse(command);
		if (!parsed.success) {
			setError(
				new InterviewRequestError(422, {
					error: "workspace_invalid",
					kind: "code",
					field: parsed.error.issues[0]?.path.join("."),
				}),
			);
			return;
		}
		setSubmitting(true);
		setError(undefined);
		setRetry(undefined);
		try {
			await execution.client.runCode(parsed.data);
		} catch (error) {
			setError(error);
			if (!(error instanceof InterviewRequestError) || error.status >= 500)
				setRetry(parsed.data);
		} finally {
			setSubmitting(false);
		}
	}

	return children({
		actions: enabled ? (
			<Button
				size="sm"
				disabled={busy || Boolean(retry)}
				onClick={() =>
					void submit({
						commandId: crypto.randomUUID(),
						language: program.language,
						source: program.source,
						input,
					})
				}
			>
				<Play aria-hidden="true" />
				{submitting
					? "Submitting…"
					: latest && codeRunPending(latest.state)
						? messages[latest.state]
						: "Run"}
			</Button>
		) : undefined,
		input: enabled ? (
			<details className="group border-b px-3 sm:px-4">
				<summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 text-sm font-medium [&::-webkit-details-marker]:hidden">
					<TextCursorInput
						aria-hidden="true"
						className="size-4 shrink-0 text-muted-foreground"
					/>
					Program input
					{input && (
						<span className="text-xs font-normal text-info-foreground">
							Added
						</span>
					)}
					<ChevronDown
						aria-hidden="true"
						className="ml-auto size-4 shrink-0 text-muted-foreground group-open:rotate-180"
					/>
				</summary>
				<label className="grid min-w-0 gap-1.5 pb-3 text-sm">
					<span className="sr-only">Program input</span>
					<textarea
						rows={3}
						maxLength={codeInputLimit}
						value={input}
						onChange={(event) => setInput(event.target.value)}
						placeholder="Enter text to pass to your program"
						className="w-full resize-y rounded-md border border-input bg-card px-2 py-1.5 font-mono text-sm"
					/>
				</label>
			</details>
		) : undefined,
		output: (available || latest || error !== undefined) && (
			<section
				ref={consoleRegion}
				aria-label="Console"
				tabIndex={-1}
				className="grid min-w-0 gap-3 px-3 py-3 sm:px-4"
			>
				<h3 className="flex items-center gap-2 text-sm font-semibold">
					<Terminal
						className="size-4 shrink-0 text-info-foreground"
						aria-hidden="true"
					/>
					Console
				</h3>
				{!latest && error === undefined && (
					<p role="status" className="text-xs text-muted-foreground">
						{submitting
							? "Submitting…"
							: readOnly
								? "Program output appears here after the candidate runs their code."
								: "Run your code to see output here."}
					</p>
				)}
				{error !== undefined && (
					<div className="grid justify-items-start gap-2">
						<InterviewAlert error={error} />
						{retry && (
							<div className="flex flex-wrap gap-2">
								<Button
									variant="outline"
									size="sm"
									disabled={busy || !enabled}
									onClick={() => void submit(retry)}
								>
									Retry previous submission
								</Button>
								<Button
									variant="ghost"
									size="sm"
									onClick={() => {
										setRetry(undefined);
										setError(undefined);
									}}
								>
									Dismiss
								</Button>
							</div>
						)}
					</div>
				)}
				{latest && execution && (
					<RunOutput
						key={latest.id}
						client={execution.client}
						run={latest}
						program={program}
						input={readOnly ? undefined : input}
					/>
				)}
			</section>
		),
	});
}

function RunOutput({
	client,
	run,
	program,
	input,
}: {
	client: WorkspaceClient;
	run: CodeRunSummary;
	program: Program;
	input?: string;
}) {
	const [output, setOutput] = useState<CodeRunOutput>();
	const [loadError, setLoadError] = useState<unknown>();
	const [attempt, setAttempt] = useState(0);
	const [digests, setDigests] = useState<{ source: string; input?: string }>();
	const pending = codeRunPending(run.state);
	// biome-ignore lint/correctness/useExhaustiveDependencies: Retry also reloads the same run.
	useEffect(() => {
		if (pending) return;
		const request = new AbortController();
		void client
			.readRun(run.id, request.signal)
			.then(setOutput)
			.catch((error) => {
				if (!request.signal.aborted) setLoadError(error);
			});
		return () => request.abort();
	}, [client, run.id, pending, attempt]);
	useEffect(() => {
		let current = true;
		const timer = setTimeout(() => {
			if (!crypto.subtle) return;
			void Promise.all([
				digestText(program.source),
				input === undefined ? undefined : digestText(input),
			])
				.then(([source, input]) => {
					if (current) setDigests({ source, input });
				})
				.catch(() => {});
		}, 150);
		return () => {
			current = false;
			clearTimeout(timer);
		};
	}, [program.source, input]);
	const stale =
		program.language !== run.language ||
		(digests && digests.source !== run.digest);
	const staleInput =
		digests?.input !== undefined && digests.input !== run.inputDigest;
	return (
		<div className="grid min-w-0 gap-2">
			<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
				<p
					role="status"
					className="flex flex-wrap items-baseline gap-2 text-xs text-muted-foreground"
				>
					<span>{codeLanguages[run.language].label}</span>
					<span
						className={cn(
							"rounded-md px-1.5 py-0.5 font-medium",
							pending
								? "bg-info text-info-foreground"
								: run.state === "succeeded"
									? "bg-success text-success-foreground"
									: "bg-error text-error-foreground",
						)}
					>
						{messages[run.state]}
					</span>
				</p>
				{stale && (
					<span className="text-xs text-muted-foreground">
						From earlier code
					</span>
				)}
				{staleInput && (
					<span className="text-xs text-muted-foreground">
						From earlier input
					</span>
				)}
			</div>
			{!pending && !output && loadError === undefined && (
				<p role="status" className="text-xs text-muted-foreground">
					Loading output…
				</p>
			)}
			{loadError !== undefined && (
				<div className="grid gap-2">
					<InterviewAlert error={loadError} />
					<Button
						variant="outline"
						size="sm"
						className="w-fit max-w-full"
						onClick={() => {
							setLoadError(undefined);
							setAttempt((value) => value + 1);
						}}
					>
						Retry loading output
					</Button>
				</div>
			)}
			{output &&
				!output.stdout &&
				!output.stderr &&
				run.state !== "interrupted" && (
					<p className="text-sm text-muted-foreground">No output.</p>
				)}
			{output?.stdout && (
				<div className="grid min-w-0 gap-1">
					<p className="text-xs font-medium text-muted-foreground">Output</p>
					<pre className="max-h-56 overflow-auto rounded-md border bg-card p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere">
						{output.stdout}
					</pre>
				</div>
			)}
			{output?.stderr && (
				<div className="grid gap-1">
					<p className="text-xs font-medium text-destructive">Errors</p>
					<pre className="max-h-48 overflow-auto rounded-md bg-error p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere text-error-foreground">
						{output.stderr}
					</pre>
				</div>
			)}
		</div>
	);
}

async function digestText(text: string) {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(text),
	);
	return Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}
