import {
	type CaptureEvent,
	type CaptureSegment,
	captureDisclosure,
	captureEventSchema,
	captureHeartbeatMs,
	captureLeaseMs,
} from "@studio/contracts";
import worklet from "./capture-audio.js?url";

export type CaptureView = {
	phase:
		| "idle"
		| "consent"
		| "connecting"
		| "permission"
		| "capturing"
		| "stopped";
	epoch?: string;
	occupied: boolean;
	connected: boolean;
	shared: boolean;
	agreed: boolean;
	otherAgreed: boolean;
	microphone: boolean;
	micOn: boolean;
	permissionReady: boolean;
	reason?: string;
	tail: CaptureSegment[];
	partial?: string;
};
export const idleCapture: CaptureView = {
	phase: "idle",
	occupied: false,
	connected: false,
	shared: false,
	agreed: false,
	otherAgreed: false,
	microphone: false,
	micOn: false,
	permissionReady: false,
	tail: [],
};

export class CaptureClient {
	private state = idleCapture;
	private socket?: WebSocket;
	private timer?: number;
	private connectTimer?: number;
	private requestOnConnect = false;
	private lastPing = 0;
	private sequence = 0;
	private pending = new Map<number, [number, number]>();
	private lease?: [number, number];
	private context?: AudioContext;
	private stream?: MediaStream;
	private node?: AudioWorkletNode;
	private generation = 0;
	private path: string;
	private publish: (view: CaptureView) => void;
	private disposed = false;

	constructor(path: string, publish: (view: CaptureView) => void) {
		this.path = path;
		this.publish = publish;
		this.connect();
	}

	connect() {
		if (this.disposed || this.socket) return;
		this.set({ phase: "idle", connected: false });
		const url = new URL(`${this.path}/live`, location.origin);
		url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
		const socket = new WebSocket(url);
		this.socket = socket;
		this.connectTimer = window.setTimeout(() => {
			if (!this.state.connected) socket.close();
		}, 10_000);
		socket.onmessage = ({ data }) => {
			if (this.socket !== socket || typeof data !== "string") return;
			try {
				const parsed = captureEventSchema.safeParse(JSON.parse(data));
				if (parsed.success) this.update(parsed.data);
			} catch {
				this.stop("disconnected");
			}
		};
		socket.onclose = () => {
			if (this.socket !== socket) return;
			this.socket = undefined;
			this.requestOnConnect = false;
			window.clearTimeout(this.connectTimer);
			this.set({ connected: false });
			window.clearInterval(this.timer);
			this.stop("disconnected", false);
		};
		this.timer = window.setInterval(() => this.tick(), 200);
		window.addEventListener("pagehide", this.onPageHide);
		document.addEventListener("freeze", this.onPageHide);
	}

	request() {
		if (this.state.connected && this.socket?.readyState === WebSocket.OPEN) {
			this.send({ type: "request" });
			return;
		}
		this.requestOnConnect = true;
		this.connect();
	}
	takeover() {
		this.send({ type: "takeover" });
	}
	agree() {
		if (this.state.epoch)
			this.send({
				type: "agree",
				epoch: this.state.epoch,
				disclosure: captureDisclosure,
			});
	}
	dispose() {
		this.disposed = true;
		this.stop("stopped");
		this.socket?.close();
		this.socket = undefined;
		window.clearTimeout(this.connectTimer);
		window.clearInterval(this.timer);
		window.removeEventListener("pagehide", this.onPageHide);
		document.removeEventListener("freeze", this.onPageHide);
	}

	private onPageHide = () => this.stop("disconnected");

	private send(value: object) {
		if (this.socket?.readyState === WebSocket.OPEN)
			this.socket.send(JSON.stringify(value));
	}

	private set(patch: Partial<CaptureView>) {
		this.state = { ...this.state, ...patch };
		if (!this.disposed) this.publish(this.state);
	}

	private remaining() {
		if (!this.lease) return 0;
		return (
			captureLeaseMs -
			Math.max(performance.now() - this.lease[0], Date.now() - this.lease[1])
		);
	}

	private arm() {
		const remaining = this.remaining();
		this.node?.port.postMessage(
			this.state.phase === "capturing" && this.context && remaining > 0
				? this.context.currentTime + remaining / 1000
				: 0,
		);
	}

	private release() {
		this.generation++;
		this.node?.port.postMessage(0);
		this.node?.disconnect();
		this.node?.port.close();
		this.node = undefined;
		for (const track of this.stream?.getTracks() ?? []) track.stop();
		this.stream = undefined;
		void this.context?.close().catch(() => {});
		this.context = undefined;
		this.lease = undefined;
		this.pending.clear();
	}

	stop(reason = "stopped", notify = true) {
		const epoch = this.state.epoch;
		this.release();
		this.set({
			epoch: undefined,
			phase: "stopped",
			reason,
			micOn: false,
			permissionReady: false,
			tail: [],
			partial: undefined,
			occupied: false,
		});
		if (!notify || !epoch) return;
		this.send({
			type: "stop",
			epoch,
			reason: ["permission", "device", "backlog"].includes(reason)
				? reason
				: "stopped",
		});
		void fetch(`${this.path}/stop`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ epoch }),
			keepalive: true,
		}).catch(() => {});
	}

	async microphone() {
		const epoch = this.state.epoch;
		if (
			!epoch ||
			!this.state.microphone ||
			this.state.phase !== "permission" ||
			this.context ||
			this.remaining() <= 0
		)
			return;
		const generation = ++this.generation;
		try {
			const context = new AudioContext();
			this.context = context;
			const resume = context.resume().then(
				() => true,
				() => false,
			);
			const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
			if (generation !== this.generation || this.remaining() <= 0) {
				for (const track of stream.getTracks()) track.stop();
				if (generation === this.generation) this.stop("expired");
				return;
			}
			this.stream = stream;
			this.set({ micOn: true });
			for (const track of stream.getTracks())
				track.addEventListener("ended", () => this.stop("device"), {
					once: true,
				});
			if (!(await resume)) throw new Error("Audio could not start");
			await context.audioWorklet.addModule(worklet);
			if (generation !== this.generation) return;
			const node = new AudioWorkletNode(context, "studio-microphone", {
				numberOfOutputs: 1,
			});
			this.node = node;
			const source = context.createMediaStreamSource(stream);
			source.connect(node);
			node.connect(context.destination);
			node.port.onmessage = ({ data }) => {
				if (data === "backlog") return this.stop("backlog");
				node.port.postMessage("ack");
				if (this.state.phase !== "capturing" || this.remaining() <= 0) return;
				if (
					this.socket?.readyState !== WebSocket.OPEN ||
					this.socket.bufferedAmount > 10_560
				) {
					this.stop("backlog");
					return;
				}
				this.socket.send(data);
			};
			this.send({ type: "ready", epoch });
		} catch {
			if (generation === this.generation) this.stop("permission");
		}
	}

	private tick() {
		const epoch = this.state.epoch;
		if (!epoch) return;
		if (this.lease && this.remaining() <= 0) return this.stop("expired");
		const now = performance.now();
		if (now - this.lastPing < captureHeartbeatMs) return;
		this.lastPing = now;
		const sequence = ++this.sequence;
		this.pending.set(sequence, [now, Date.now()]);
		for (const [id, [sent]] of this.pending)
			if (now - sent >= captureLeaseMs) this.pending.delete(id);
		this.send({ type: "heartbeat", epoch, sequence });
	}

	private update(event: CaptureEvent) {
		switch (event.type) {
			case "idle":
				window.clearTimeout(this.connectTimer);
				if (this.state.epoch) this.release();
				this.set({
					...idleCapture,
					connected: true,
					occupied: event.occupied,
					shared: event.shared,
					tail: this.state.tail,
				});
				if (this.requestOnConnect) {
					this.requestOnConnect = false;
					if (!event.occupied) this.request();
				}
				break;
			case "state":
				if (this.state.epoch !== event.epoch) {
					this.release();
					this.lastPing = -Infinity;
				}
				this.set({
					epoch: event.epoch,
					phase: event.phase,
					agreed: event.agreed,
					otherAgreed: event.otherAgreed,
					microphone: event.microphone,
				});
				if (event.phase === "permission" && !event.microphone)
					this.send({ type: "ready", epoch: event.epoch });
				this.arm();
				this.tick();
				break;
			case "lease": {
				if (event.epoch !== this.state.epoch) return;
				const sent = this.pending.get(event.sequence);
				if (!sent) return;
				if (
					(this.lease && this.remaining() <= 0) ||
					Math.max(performance.now() - sent[0], Date.now() - sent[1]) >=
						captureLeaseMs
				)
					return this.stop("expired");
				this.lease = sent;
				for (const sequence of this.pending.keys())
					if (sequence <= event.sequence) this.pending.delete(sequence);
				this.arm();
				this.set({ permissionReady: true });
				break;
			}
			case "stopped":
				if (
					!event.epoch ||
					!this.state.epoch ||
					event.epoch === this.state.epoch
				)
					this.stop(event.reason, false);
				break;
			case "partial":
				if (this.state.phase === "capturing") this.set({ partial: event.text });
				break;
			case "segment":
				if (this.state.phase === "capturing")
					this.set({
						partial: undefined,
						tail: [...this.state.tail, event.segment].slice(-12),
					});
				break;
		}
	}
}
