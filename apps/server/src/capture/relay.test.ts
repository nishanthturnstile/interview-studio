import {
	type CaptureEvent,
	captureDisclosure,
	captureFrameBytes,
} from "@studio/contracts";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { CaptureRelay } from "./relay.ts";
import type { CaptureActor, CaptureStore } from "./store.ts";

const id = "b62f435d-b935-47d0-a7e8-792114e4db21";
const epoch = "e151336b-5262-4b55-84ef-2113f1447e3d";
const candidate = {
	role: "candidate",
	tokenHash: "fixture",
} satisfies CaptureActor;
const panelist = {
	role: "panelist",
	staff: { userId: "user", sessionId: "session" },
} satisfies CaptureActor;
const flush = () => vi.advanceTimersByTimeAsync(0);
const control = (type: string, rest = {}) =>
	JSON.stringify({ type, epoch, ...rest });

function setup(shared = false) {
	const stop = vi.fn(async () => {});
	const send = vi.fn(() => true);
	const stopStream = vi.fn();
	const store: CaptureStore = {
		read: async (_id, actor) => ({
			role: actor.role,
			session: actor.role,
			shared,
		}),
		request: async () => ({ id: epoch, remainingMs: 60000 }),
		agree: async () => {},
		check: async () => {},
		start: async () => 0,
		stop,
		finalize: async () => undefined,
	};
	const opened: string[] = [];
	const relay = new CaptureRelay(store, async (source) => {
		opened.push(source);
		return { send, stop: stopStream };
	});
	const left: CaptureEvent[] = [];
	const right: CaptureEvent[] = [];
	const c = relay.attach(
		id,
		candidate,
		{ role: "candidate", session: "candidate", shared },
		left.push.bind(left),
		() => {},
	);
	const p = relay.attach(
		id,
		panelist,
		{ role: "panelist", session: "panelist", shared },
		right.push.bind(right),
		() => {},
	);
	if (!c || !p) throw new Error("Peers did not connect");
	return { relay, c, p, left, right, opened, stop, send, stopStream };
}

beforeEach(() =>
	vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "performance"] }),
);
afterEach(() => vi.useRealTimers());

describe("capture relay", () => {
	it("requires two agreements and stops both streams before acknowledging a remote stop", async () => {
		const { relay, c, p, left, right, opened, send, stop, stopStream } =
			setup();
		try {
			p.message(JSON.stringify({ type: "request" }));
			await flush();
			p.message(control("agree", { disclosure: captureDisclosure }));
			await flush();
			expect(opened).toEqual([]);
			c.message(control("agree", { disclosure: captureDisclosure }));
			await flush();
			expect(opened).toEqual(["candidate", "panelist"]);
			c.message(control("heartbeat", { sequence: 1 }));
			p.message(control("heartbeat", { sequence: 1 }));
			c.message(control("ready"));
			p.message(control("ready"));
			await flush();
			expect(right.at(-1)).toMatchObject({ phase: "capturing" });
			const frame = new Uint8Array(captureFrameBytes);
			new DataView(frame.buffer).setUint32(0, 1);
			c.message(frame);
			expect(send).toHaveBeenCalledOnce();
			await relay.stopFrom(id, epoch, {
				role: "candidate",
				session: "candidate",
				shared: false,
			});
			c.message(frame);
			expect(send).toHaveBeenCalledOnce();
			expect(stopStream).toHaveBeenCalledTimes(2);
			expect(stop).toHaveBeenCalledOnce();
			expect(left.at(-1)).toMatchObject({ type: "stopped" });
			expect(right.at(-1)).toMatchObject({ type: "stopped" });
		} finally {
			await relay.close();
		}
	});

	it("uses one stream in person and expires after one heartbeat goes silent", async () => {
		const { relay, c, p, right, opened, stop } = setup(true);
		try {
			p.message(JSON.stringify({ type: "request" }));
			await flush();
			for (const peer of [c, p])
				peer.message(control("agree", { disclosure: captureDisclosure }));
			await flush();
			expect(opened).toEqual(["shared"]);
			for (const peer of [c, p]) {
				peer.message(control("heartbeat", { sequence: 1 }));
				peer.message(control("ready"));
			}
			await flush();
			await vi.advanceTimersByTimeAsync(2000);
			p.message(control("heartbeat", { sequence: 2 }));
			await vi.advanceTimersByTimeAsync(4500);
			expect(right.at(-1)).toMatchObject({
				type: "stopped",
				reason: "expired",
			});
			expect(stop).toHaveBeenCalledTimes(1);
		} finally {
			await relay.close();
		}
	});
	it("releases the streams before retrying a failed durable stop", async () => {
		const { relay, c, p, send, stop, stopStream } = setup();
		try {
			p.message(JSON.stringify({ type: "request" }));
			await flush();
			for (const peer of [c, p])
				peer.message(control("agree", { disclosure: captureDisclosure }));
			await flush();
			for (const peer of [c, p]) {
				peer.message(control("heartbeat", { sequence: 1 }));
				peer.message(control("ready"));
			}
			await flush();
			stop.mockRejectedValueOnce(
				new Error("Transient database connection loss"),
			);
			await expect(
				relay.stopFrom(id, epoch, {
					role: "candidate",
					session: "candidate",
					shared: false,
				}),
			).rejects.toThrow("Transient database connection loss");
			expect(stopStream).toHaveBeenCalledTimes(2);
			const frame = new Uint8Array(captureFrameBytes);
			new DataView(frame.buffer).setUint32(0, 1);
			p.message(frame);
			expect(send).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(2250);
			expect(stop).toHaveBeenCalledTimes(2);
		} finally {
			await relay.close();
		}
	});
});
