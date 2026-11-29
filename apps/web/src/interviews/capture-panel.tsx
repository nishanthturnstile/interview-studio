import { captureAvailabilitySchema } from "@studio/contracts";
import { ArrowDown, Mic, MicOff } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useInterviewResource } from "./api";
import { CaptureClient, idleCapture } from "./capture-client";

const stopped: Record<string, string> = {
	stopped: "Transcription stopped.",
	disconnected:
		"A participant disconnected. Both people can agree again after reconnecting.",
	expired: "The capture connection expired. Both people need to agree again.",
	permission:
		"Microphone permission was denied or the microphone could not start.",
	device: "The microphone connection ended.",
	provider:
		"Transcription is unavailable. Continue the interview with manual notes.",
	capacity: "Transcription is busy. Try again shortly.",
	backlog: "Audio could not keep up. Transcription stopped.",
	access: "The interview access changed.",
	closed: "The round has ended.",
	limit: "The capture limit was reached.",
	restart: "The service restarted. Both people need to agree again.",
};

export function CapturePanel({
	path,
	panelist,
	compact,
	onOpenEvidence,
}: {
	path: string;
	panelist?: boolean;
	compact?: boolean;
	onOpenEvidence?: () => void;
}) {
	const [view, setView] = useState(idleCapture);
	const resource = useInterviewResource(
		`${path}/capture`,
		captureAvailabilitySchema,
	);
	const availability = resource.data;
	const failed = Boolean(resource.error);
	const available = availability?.enabled && !failed;
	const client = useRef<CaptureClient>(null);
	useEffect(() => {
		if (!available) return;
		const session = new CaptureClient(`/api${path}/capture`, setView);
		client.current = session;
		return () => {
			session.dispose();
			client.current = null;
		};
	}, [available, path]);
	const captions = useRef<HTMLElement>(null);
	const followCaptions = useRef(true);
	useEffect(() => {
		const region = captions.current;
		if (!view.tail.length && !view.partial) followCaptions.current = true;
		if (region && followCaptions.current)
			region.scrollTop = region.scrollHeight;
	}, [view.tail, view.partial]);
	if (availability?.availability === "disabled") return null;
	const ongoing = view.epoch !== undefined;
	const status = failed
		? "Couldn’t check transcription availability."
		: availability?.availability === "setup"
			? panelist
				? "Transcription is awaiting speech provider setup."
				: "Transcription is unavailable for this interview."
			: !availability
				? "Checking transcription availability…"
				: view.phase === "stopped"
					? stopped[view.reason ?? ""]
					: view.phase === "capturing"
						? view.micOn
							? "Microphone on. Transcription is active."
							: "Shared microphone is active."
						: view.phase === "permission"
							? view.micOn
								? "Microphone on. Waiting for the other participant."
								: view.microphone
									? "Microphone permission needed"
									: "Waiting for the shared microphone"
							: view.phase === "consent"
								? view.agreed
									? "Waiting for the other participant to agree."
									: "Your agreement is needed."
								: view.phase === "connecting"
									? "Connecting to transcription…"
									: view.occupied
										? "Transcription is open in another tab."
										: view.connected
											? "Transcription is off."
											: "Connecting capture controls…";
	return (
		<section
			aria-label="Interview transcription"
			className={
				compact
					? "space-y-3 border-t border-border bg-info/30 px-4 py-4"
					: "space-y-3 rounded-xl border border-border bg-info/30 px-4 py-4"
			}
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h2 className="flex items-center gap-2 font-semibold tracking-tight">
					{view.micOn ? (
						<Mic className="size-4" aria-hidden />
					) : (
						<MicOff className="size-4" aria-hidden />
					)}
					Interview transcription
				</h2>
				{onOpenEvidence && (
					<Button
						type="button"
						variant="ghost"
						size="sm"
						onClick={onOpenEvidence}
					>
						<ArrowDown aria-hidden />
						Transcript and evidence
					</Button>
				)}
			</div>
			{availability?.fixture && view.phase !== "consent" && (
				<p className="text-sm text-muted-foreground">
					Demo mode uses sample captions.
				</p>
			)}

			<p
				role="status"
				className="flex items-start gap-2 text-sm text-muted-foreground"
			>
				<span
					aria-hidden="true"
					className={`mt-1.5 size-2 shrink-0 rounded-full ${view.phase === "capturing" ? "bg-success-foreground" : ongoing ? "bg-info-foreground" : "bg-muted-foreground/50"}`}
				/>
				{status}
			</p>
			{view.phase === "consent" && (
				<div className="max-w-[65ch] space-y-2 text-sm">
					<p>
						{availability?.fixture
							? "This rehearsal uses a demo transcription provider."
							: "Studio sends microphone audio to the speech provider for transcription."}{" "}
						{view.shared
							? "The panelist’s device captures audio for both participants."
							: "Each participant uses their own microphone."}
					</p>
					<p>
						The assigned panelist can review the transcript until feedback is
						submitted or it expires. Approved excerpts can appear on the
						scorecard shared with HR and the director.
					</p>
					<p>
						Either person can stop transcription and continue the interview.
					</p>
				</div>
			)}
			<div className="flex flex-wrap gap-2">
				{available &&
					panelist &&
					!ongoing &&
					!view.occupied &&
					view.phase !== "stopped" && (
						<Button
							size="sm"
							variant="outline"
							disabled={!view.connected}
							onClick={() => client.current?.request()}
						>
							Request transcription
						</Button>
					)}
				{available &&
					view.phase === "stopped" &&
					(panelist || !view.connected) && (
						<Button
							size="sm"
							variant="outline"
							onClick={() => {
								if (panelist) client.current?.request();
								else client.current?.connect();
							}}
						>
							{panelist ? "Request transcription again" : "Reconnect control"}
						</Button>
					)}
				{failed && (
					<Button size="sm" variant="outline" onClick={resource.refresh}>
						Retry
					</Button>
				)}
				{view.occupied && (
					<Button
						size="sm"
						variant="outline"
						onClick={() => client.current?.takeover()}
					>
						Use this tab
					</Button>
				)}
				{view.phase === "consent" && !view.agreed && (
					<Button size="sm" onClick={() => client.current?.agree()}>
						Agree to transcription
					</Button>
				)}
				{view.phase === "permission" && view.microphone && !view.micOn && (
					<Button
						size="sm"
						disabled={!view.permissionReady}
						onClick={() => void client.current?.microphone()}
					>
						Enable microphone
					</Button>
				)}
				{ongoing && (
					<Button
						size="sm"
						variant="outline"
						onClick={() => client.current?.stop()}
					>
						{!panelist && view.phase === "consent" && !view.agreed
							? "Decline transcription"
							: "Stop transcription"}
					</Button>
				)}
			</div>
			{panelist && (view.tail.length > 0 || view.partial) && (
				<section
					aria-label="Private live captions"
					ref={captions}
					onScroll={(event) => {
						const region = event.currentTarget;
						followCaptions.current =
							region.scrollHeight - region.clientHeight - region.scrollTop < 24;
					}}
					className="max-h-44 space-y-2 overflow-auto rounded-lg border border-border bg-card p-3 text-sm [overflow-wrap:anywhere]"
				>
					{view.tail.map((line) => (
						<p key={line.id}>
							<strong className="block text-xs font-semibold text-info-foreground">
								{line.gap
									? "Caption gap"
									: line.source === "shared"
										? "Shared microphone"
										: line.source === "candidate"
											? "Candidate microphone"
											: "Panelist microphone"}
							</strong>{" "}
							{line.text}
						</p>
					))}
					{view.partial && (
						<p className="text-muted-foreground">{view.partial}</p>
					)}
				</section>
			)}
		</section>
	);
}
