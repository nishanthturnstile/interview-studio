import {
	artifactSnapshotSchema,
	type EvidenceContent,
	type reviewedEvidenceSchema,
} from "@studio/contracts";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, Code2, PenTool } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import type { z } from "zod";
import { accessDenied, interviewRequest } from "./api";
import { InterviewAlert, InterviewLoading } from "./display";

import { loadWorkspaceBoard } from "./workspace-board-entry";

export const sourceLabel = {
	candidate: "Candidate",
	panelist: "Panelist",
	shared: "Shared microphone",
};

const Code = lazy(async () => ({
	default: (await import("./workspace-code")).WorkspaceCode,
}));
const Board = lazy(loadWorkspaceBoard);
const readOnly = () => {};

export function PinnedRevision({
	path,
	content,
}: {
	path: string;
	content: Extract<EvidenceContent, { kind: "artifact" }>;
}) {
	const [open, setOpen] = useState(false);
	const code = useQuery({
		queryKey: ["cited-artifact", path, "code"],
		queryFn: ({ signal }) =>
			interviewRequest(path, artifactSnapshotSchema("code"), { signal }),
		enabled: open && content.artifactKind === "code",
		gcTime: 0,
		refetchInterval: 8000,
	});
	const drawing = useQuery({
		queryKey: ["cited-artifact", path, "board"],
		queryFn: ({ signal }) =>
			interviewRequest(path, artifactSnapshotSchema("board"), { signal }),
		enabled: open && content.artifactKind === "board",
		gcTime: 0,
		refetchInterval: 8000,
	});
	const request = content.artifactKind === "code" ? code : drawing;
	return (
		<details
			className="group/citation"
			onToggle={(event) => setOpen(event.currentTarget.open)}
		>
			<summary className="flex cursor-pointer list-none items-center gap-3 rounded-md py-1 font-medium [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
				{content.artifactKind === "code" ? (
					<Code2 aria-hidden className="size-4 shrink-0 text-info-foreground" />
				) : (
					<PenTool
						aria-hidden
						className="size-4 shrink-0 text-info-foreground"
					/>
				)}
				<span className="min-w-0 flex-1">{content.label}</span>
				<ChevronDown
					aria-hidden
					className="size-4 shrink-0 text-muted-foreground group-open/citation:rotate-180"
				/>
			</summary>
			{open && (
				<div className="mt-2 space-y-2">
					{request.error && <InterviewAlert error={request.error} />}
					{request.isPending && <InterviewLoading />}
					{!accessDenied(request.error) && request.data && (
						<Suspense fallback={<InterviewLoading />}>
							<p className="text-muted-foreground">
								Saved revision {request.data.sequence}
							</p>
							{content.artifactKind === "code" &&
								code.data?.revisionId === content.revisionId && (
									<Code
										value={code.data.payload}
										readOnly
										onChange={readOnly}
									/>
								)}
							{content.artifactKind === "board" &&
								drawing.data?.revisionId === content.revisionId && (
									<Board
										value={drawing.data.payload}
										readOnly
										onChange={readOnly}
									/>
								)}
						</Suspense>
					)}
				</div>
			)}
		</details>
	);
}

export function ApprovedEvidence({
	evidence,
	path,
}: {
	evidence?: z.infer<typeof reviewedEvidenceSchema>[];
	path?: string;
}) {
	if (!evidence?.length) return null;
	return (
		<section className="min-w-0 space-y-3 rounded-xl border border-border bg-card p-4 sm:px-5">
			<h4 className="text-base font-semibold tracking-tight">
				Approved evidence
			</h4>
			<ul className="divide-y divide-border border-t border-border text-sm">
				{evidence.map(({ id, content }) => (
					<li key={id} className="space-y-1 py-3">
						{content.kind === "artifact" ? (
							path ? (
								<PinnedRevision
									path={`${path}/evidence/${id}`}
									content={content}
								/>
							) : (
								<p className="break-words">{content.label}</p>
							)
						) : (
							<>
								<p className="font-medium">
									{content.kind === "topic"
										? "Unresolved L2 topic"
										: content.kind === "summary"
											? "Evidence summary"
											: content.speaker
												? `Excerpt · ${sourceLabel[content.speaker]}`
												: "Excerpt · Attribution uncertain"}
								</p>
								<p className="whitespace-pre-wrap break-words">
									{content.text}
								</p>
							</>
						)}
					</li>
				))}
			</ul>
		</section>
	);
}
