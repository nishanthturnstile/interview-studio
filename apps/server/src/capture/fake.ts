import type { SpeechAdapter } from "./relay.ts";

export const fakeSpeech: SpeechAdapter = async (_source, events) => {
	let frames = 0;
	return {
		send: () => {
			frames++;
			if (frames % 100 === 0)
				events.final(
					`fixture-${frames}`,
					(frames - 100) * 20,
					frames * 20,
					"I would test the result with a small example.",
				);
			return true;
		},
		stop: () => {},
	};
};
