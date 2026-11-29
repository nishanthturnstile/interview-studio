import { WebSocket } from "ws";
import { z } from "zod";
import type { SpeechAdapter, SpeechStream } from "./relay.ts";

const endpoint = "wss://api.openai.com/v1/realtime?intent=transcription";
const sessionEvent = z.object({
	type: z.string(),
	item_id: z.string().min(1).max(128).optional(),
	content_index: z.number().int().nonnegative().max(32).optional(),
	transcript: z.string().max(4096).optional(),
	delta: z.string().max(4096).optional(),
});
const appended = "conversation.item.input_audio_transcription.";
const bytesPerFrame = 960;

type Turn = { from: number; to: number; queuedAt: number };
type Final = { index: number; text: string };

export function realtimeSpeech(
	key: string,
	model = "gpt-live-transcribe",
	project?: string,
): SpeechAdapter {
	return (_source, events, parent) =>
		new Promise<SpeechStream>((resolve, reject) => {
			const ws = new WebSocket(endpoint, {
				headers: {
					Authorization: `Bearer ${key}`,
					...(project && { "OpenAI-Project": project }),
				},
				maxPayload: 65_536,
				handshakeTimeout: 8000,
				perMessageDeflate: false,
			});
			let configured = false;
			let stopped = false;
			let frame = 0;
			let first = 0;
			let count = 0;
			let silence = 0;
			const pending: Turn[] = [];
			const turns = new Map<string, Turn>();
			const early = new Map<string, Final>();
			const deltas = new Map<string, string>();
			const completed = new Set<string>();
			const deadline = AbortSignal.timeout(10_000);
			const overdue = setInterval(() => {
				const now = performance.now();
				if (
					[...pending, ...turns.values()].some(
						(turn) => now - turn.queuedAt > 12_000,
					)
				)
					fail();
			}, 1000).unref();
			const end = () => {
				if (stopped) return;
				stopped = true;
				clearInterval(overdue);
				parent.removeEventListener("abort", end);
				deadline.removeEventListener("abort", fail);
				pending.length = 0;
				turns.clear();
				early.clear();
				deltas.clear();
				ws.terminate();
				if (!configured) reject(new Error("Transcription connection closed"));
			};
			function fail() {
				if (stopped) return;
				end();
				events.fail("provider");
			}
			ws.on("error", fail);
			if (parent.aborted) return end();
			parent.addEventListener("abort", end, { once: true });
			deadline.addEventListener("abort", fail, { once: true });
			const output = (data: object) => {
				if (
					stopped ||
					ws.readyState !== WebSocket.OPEN ||
					ws.bufferedAmount > 16_000
				)
					return false;
				ws.send(JSON.stringify(data), (error) => {
					if (error) fail();
				});
				return true;
			};
			const commit = () => {
				if (count < 5) return true;
				if (
					pending.length + turns.size >= 8 ||
					!output({ type: "input_audio_buffer.commit" })
				)
					return false;
				pending.push({
					from: first * 20,
					to: frame * 20,
					queuedAt: performance.now(),
				});
				count = 0;
				silence = 0;
				return true;
			};
			const deliver = (item: string, final: Final, turn: Turn) => {
				turns.delete(item);
				early.delete(item);
				deltas.delete(item);
				completed.add(item);
				if (completed.size > 512) {
					const previous = completed.values().next().value;
					if (previous) completed.delete(previous);
				}
				events.final(`${item}:${final.index}`, turn.from, turn.to, final.text);
			};
			const stream: SpeechStream = {
				stop: end,
				send: (pcm) => {
					if (!configured || stopped || pcm.byteLength !== bytesPerFrame)
						return false;
					frame++;
					const samples = new DataView(
						pcm.buffer,
						pcm.byteOffset,
						pcm.byteLength,
					);
					let energy = 0;
					for (let offset = 0; offset < pcm.byteLength; offset += 2)
						energy += samples.getInt16(offset, true) ** 2;
					const audible = energy / 480 >= 140 ** 2;
					if (!audible && count === 0) return true;
					if (count === 0) first = frame - 1;
					if (
						!output({
							type: "input_audio_buffer.append",
							audio: Buffer.from(pcm).toString("base64"),
						})
					)
						return false;
					count++;
					silence = audible ? 0 : silence + 1;
					return !(silence >= 20 || count >= 500) || commit();
				},
			};
			ws.on("close", fail);
			ws.on("open", () => {
				if (
					!output({
						type: "session.update",
						session: {
							type: "transcription",
							audio: {
								input: {
									format: { type: "audio/pcm", rate: 24000 },
									transcription: { model, delay: "low" },
									turn_detection: null,
								},
							},
						},
					})
				)
					fail();
			});
			ws.on("message", (message) => {
				if (stopped) return;
				let event: z.infer<typeof sessionEvent>;
				try {
					event = sessionEvent.parse(JSON.parse(message.toString()));
				} catch {
					fail();
					return;
				}
				if (event.type === "error" || event.type === `${appended}failed`)
					return fail();
				if (event.type === "session.updated") {
					configured = true;
					deadline.removeEventListener("abort", fail);
					resolve(stream);
					return;
				}
				const item = event.item_id;
				if (!configured || !item || completed.has(item)) return;
				if (event.type === "input_audio_buffer.committed") {
					if (turns.has(item)) return;
					const turn = pending.shift();
					if (!turn) return fail();
					const final = early.get(item);
					if (final) deliver(item, final, turn);
					else turns.set(item, turn);
				} else if (
					event.type === `${appended}delta` &&
					event.delta !== undefined
				) {
					const text = ((deltas.get(item) ?? "") + event.delta).slice(0, 4096);
					deltas.set(item, text);
					if (deltas.size > 8) return fail();
					events.partial(text);
				} else if (
					event.type === `${appended}completed` &&
					event.transcript !== undefined
				) {
					const final = {
						index: event.content_index ?? 0,
						text: event.transcript,
					};
					const turn = turns.get(item);
					if (turn) deliver(item, final, turn);
					else {
						early.set(item, final);
						if (early.size > 8) fail();
					}
				}
			});
		});
}
