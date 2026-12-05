import { expect, test, vi } from "vite-plus/test";
import { localSpeech } from "./local-speech.ts";

test("submits speech as WAV after a pause and cancels in-flight transcription on stop", async () => {
	const base = new URL("http://127.0.0.1:8178");
	const response = Promise.withResolvers<Response>();
	const request = vi.fn<typeof fetch>(async (url) =>
		String(url) === base.href ? new Response() : response.promise,
	);
	const events = { final: vi.fn(), partial: vi.fn(), fail: vi.fn() };
	const stream = await localSpeech(base, request)(
		"candidate",
		events,
		new AbortController().signal,
	);
	const quiet = new Uint8Array(960);
	const voice = Uint8Array.from(quiet, () => 8);
	const utterance = () => {
		for (let frame = 0; frame < 10; frame++)
			expect(stream.send(voice)).toBe(true);
		for (let frame = 0; frame < 20; frame++)
			expect(stream.send(quiet)).toBe(true);
	};
	stream.send(quiet);
	expect(request).toHaveBeenCalledOnce();
	utterance();
	await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
	const [url, init] = request.mock.calls[1];
	expect(String(url)).toBe("http://127.0.0.1:8178/inference");
	if (!(init?.body instanceof FormData)) throw new Error("Expected audio form");
	const file = init.body.get("file");
	if (!(file instanceof File)) throw new Error("Expected WAV file");
	const wav = Buffer.from(await file.arrayBuffer());
	expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
	expect(wav.readUInt32LE(24)).toBe(24_000);
	expect(wav.readUInt32LE(40)).toBe(30 * 960);
	response.resolve(Response.json({ text: " A transcript. " }));
	await vi.waitFor(() =>
		expect(events.final).toHaveBeenCalledWith(
			"local-20",
			20,
			620,
			"A transcript.",
		),
	);

	const late = Promise.withResolvers<Response>();
	request.mockImplementationOnce(() => late.promise);
	utterance();
	await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
	stream.stop();
	expect(request.mock.calls[2][1]?.signal?.aborted).toBe(true);
	late.resolve(Response.json({ text: "Late transcript" }));
	await new Promise((resolve) => setImmediate(resolve));
	expect(events.final).toHaveBeenCalledOnce();
	expect(events.fail).not.toHaveBeenCalled();
});
