import { upgradeWebSocket } from "@hono/node-server";
import { captureStopSchema } from "@studio/contracts";
import type { Context, Next } from "hono";
import type { WSContext } from "hono/ws";
import { WebSocket } from "ws";
import { readBody } from "../interviews/http.ts";
import { InterviewProblem } from "../interviews/problem.ts";
import type { interviewFeatureMode } from "./config.ts";
import type { CaptureRelay } from "./relay.ts";
import type { CaptureActor, CaptureStore } from "./store.ts";

export function captureHttp(
	store: CaptureStore,
	relay: CaptureRelay | undefined,
	origins: readonly string[],
	mode: ReturnType<typeof interviewFeatureMode>,
) {
	return {
		status: async (round: string, actor: CaptureActor) => {
			await store.read(round, actor);
			return {
				enabled: Boolean(relay),
				availability:
					mode === "disabled" ? "disabled" : relay ? "ready" : "setup",
				fixture: mode === "fake",
			} as const;
		},
		stop: async (c: Context, round: string, actor: CaptureActor) => {
			const { epoch } = await readBody(c, captureStopSchema);
			const identity = await store.read(round, actor);
			await relay?.stopFrom(round, epoch, identity);
			return c.json({ id: round });
		},
		open: async (
			c: Context,
			next: Next,
			round: string,
			actor: CaptureActor,
		) => {
			if (!relay || c.req.header("upgrade")?.toLowerCase() !== "websocket")
				throw new InterviewProblem(404, "not_found");
			if (!origins.includes(c.req.header("origin") ?? ""))
				throw new InterviewProblem(403, "untrusted_origin");
			const identity = await store.read(round, actor);
			let peer: ReturnType<CaptureRelay["attach"]>;
			return upgradeWebSocket(() => ({
				onOpen: (_, ws: WSContext) => {
					const raw = ws.raw;
					if (!(raw instanceof WebSocket)) return ws.close(1011);
					peer = relay.attach(
						round,
						actor,
						identity,
						(event) => {
							if (raw.bufferedAmount > 16_384) raw.terminate();
							else if (raw.readyState === WebSocket.OPEN)
								raw.send(JSON.stringify(event));
						},
						() => raw.terminate(),
					);
					if (!peer) ws.close(1013);
				},
				onMessage: ({ data }, ws) => {
					if (typeof data === "string") peer?.message(data);
					else if (data instanceof ArrayBuffer)
						peer?.message(new Uint8Array(data));
					else ws.close(1008);
				},
				onClose: () => peer?.detach(),
				onError: () => peer?.detach(),
			}))(c, next);
		},
	};
}
export type CaptureHttp = ReturnType<typeof captureHttp>;
