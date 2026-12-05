import { captureFrameBytes } from "@studio/contracts";
import { z } from "zod";
import type { SpeechAdapter } from "./relay.ts";

const sampleRate = 24_000;
const frameMs = 20;
const pcmBytes = captureFrameBytes - 4;
const maxFrames = 400;
const silenceFrames = 20;
const transcript = z.object({ text: z.string().max(4096) });

function wav(pcm: Buffer<ArrayBuffer>) {
	const header = Buffer.alloc(44);
	header.write("RIFF", 0);
	header.writeUInt32LE(36 + pcm.length, 4);
	header.write("WAVEfmt ", 8);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20); // PCM
	header.writeUInt16LE(1, 22); // Mono
	header.writeUInt32LE(sampleRate, 24);
	header.writeUInt32LE(sampleRate * 2, 28);
	header.writeUInt16LE(2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36);
	header.writeUInt32LE(pcm.length, 40);
	return new Blob([header, pcm], { type: "audio/wav" });
}

export function localSpeech(base: URL, request = fetch): SpeechAdapter {
	const endpoint = new URL("inference", base);
	return async (_source, events, parent) => {
		const health = await request(base, {
			redirect: "error",
			signal: AbortSignal.any([parent, AbortSignal.timeout(3000)]),
		});
		await health.body?.cancel();
		if (!health.ok) throw new Error("Local transcription server unavailable");
		parent.throwIfAborted();

		const controller = new AbortController();
		const signal = AbortSignal.any([parent, controller.signal]);
		const buffer = Buffer.alloc(pcmBytes * maxFrames);
		let frame = 0;
		let count = 0;
		let spoken = 0;
		let silence = 0;
		let pending = 0;
		let tail = Promise.resolve();
		const stop = () => controller.abort();
		signal.addEventListener("abort", () => buffer.fill(0), { once: true });

		const commit = () => {
			const end = frame * frameMs;
			const start = end - count * frameMs;
			const size = count * pcmBytes;
			const audio = spoken >= 5 ? wav(buffer.subarray(0, size)) : undefined;
			buffer.fill(0, 0, size);
			count = 0;
			spoken = 0;
			silence = 0;
			if (!audio) return true;
			if (pending >= 2) return false;
			pending++;
			tail = tail
				.then(async () => {
					if (signal.aborted) return;
					const form = new FormData();
					form.set("file", audio, "speech.wav");
					form.set("response_format", "json");
					const response = await request(endpoint, {
						method: "POST",
						body: form,
						redirect: "error",
						signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
					});
					if (!response.ok) {
						await response.body?.cancel();
						throw new Error("Local transcription failed");
					}
					const text = transcript.parse(await response.json()).text.trim();
					if (!signal.aborted && text)
						events.final(`local-${start}`, start, end, text);
				})
				.catch(() => {
					if (signal.aborted) return;
					stop();
					events.fail("provider");
				})
				.finally(() => {
					pending--;
				});
			return true;
		};

		return {
			stop,
			send: (pcm) => {
				if (signal.aborted || pcm.byteLength !== pcmBytes) return false;
				frame++;
				const samples = new DataView(pcm.buffer, pcm.byteOffset, pcmBytes);
				let energy = 0;
				for (let offset = 0; offset < pcmBytes; offset += 2)
					energy += samples.getInt16(offset, true) ** 2;
				const audible = energy / (pcmBytes / 2) >= 140 ** 2;
				if (!audible && count === 0) return true;
				buffer.set(pcm, count * pcmBytes);
				count++;
				if (audible) spoken++;
				silence = audible ? 0 : silence + 1;
				return (silence < silenceFrames && count < maxFrames) || commit();
			},
		};
	};
}
