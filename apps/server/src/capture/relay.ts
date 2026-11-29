import {
	type CaptureEvent,
	type CaptureSource,
	type CaptureStopReason,
	captureControlSchema,
	captureFrameBytes,
	captureLeaseMs,
} from "@studio/contracts";
import { bindCaptureFence } from "./fence.ts";
import type {
	CaptureActor,
	CaptureParticipant,
	CaptureStore,
} from "./store.ts";

export type SpeechStream = {
	send: (pcm: Uint8Array) => boolean;
	stop: () => void;
};
export type SpeechEvents = {
	partial: (text: string) => void;
	final: (item: string, startMs: number, endMs: number, text: string) => void;
	fail: (reason: "provider" | "backlog") => void;
};
export type SpeechAdapter = (
	source: CaptureSource,
	events: SpeechEvents,
	signal: AbortSignal,
) => Promise<SpeechStream>;

type Peer = {
	actor: CaptureActor;
	session: string;
	send: (event: CaptureEvent) => void;
	close: () => void;
	heartbeat: number;
	receivedAt: number;
	frame: number;
};
type Epoch = {
	id: string;
	phase: "consent" | "connecting" | "permission" | "capturing";
	two: boolean;
	deadline: number;
	authorizedUntil?: number;
	remainingMs: number;
	offsetMs: number;
	transmitting: number | undefined;
	peers: [Peer, Peer];
	agreed: Set<Peer>;
	ready: Set<Peer>;
	streams: Map<CaptureSource, SpeechStream>;
	signal: AbortController;
	renewing: boolean;
	starting: boolean;
	seen: [number, number];
	cleanup: () => void;
};
type Room = {
	peers: Set<Peer>;
	epoch?: Epoch;
	opening: boolean;
	ended?: Promise<void>;
	pendingStop?: {
		epoch: Epoch;
		reason: CaptureStopReason;
		duration: number;
		retryAt: number;
	};
};
const setupMs = 45_000;
const maxRounds = 2;

export class CaptureRelay {
	private rooms = new Map<string, Room>();
	private timer: ReturnType<typeof setInterval>;
	private openSpeech: SpeechAdapter;
	private store: CaptureStore;
	private stopping = false;

	constructor(store: CaptureStore, openSpeech: SpeechAdapter) {
		this.store = store;
		this.openSpeech = openSpeech;
		this.timer = setInterval(() => this.tick(), 250).unref();
	}

	attach(
		round: string,
		actor: CaptureActor,
		identity: CaptureParticipant,
		send: Peer["send"],
		close: Peer["close"],
	) {
		if (this.stopping || (this.rooms.size >= 32 && !this.rooms.has(round)))
			return;
		const room = this.rooms.get(round) ?? {
			peers: new Set<Peer>(),
			opening: false,
		};
		if (
			[...room.peers].filter((peer) => peer.actor.role === actor.role).length >=
			2
		)
			return;
		this.rooms.set(round, room);
		const peer: Peer = {
			actor,
			session: identity.session,
			send,
			close,
			heartbeat: 0,
			receivedAt: 0,
			frame: 0,
		};
		room.peers.add(peer);
		peer.send({
			type: "idle",
			occupied: room.epoch !== undefined,
			shared: identity.shared,
		});
		return {
			message: (data: string | Uint8Array) => {
				if (typeof data !== "string") {
					this.audio(round, room, peer, data);
					return;
				}
				let value: unknown;
				try {
					value = JSON.parse(data);
				} catch {
					close();
					return;
				}
				const parsed = captureControlSchema.safeParse(value);
				if (parsed.success) {
					void this.control(
						round,
						room,
						peer,
						identity.shared,
						parsed.data,
					).catch(() => {
						const epoch = room.epoch;
						if (epoch?.peers.includes(peer))
							this.stop(round, room, epoch, "access");
						else peer.send({ type: "stopped", reason: "access" });
					});
				} else close();
			},
			detach: () => {
				room.peers.delete(peer);
				if (room.epoch?.peers.includes(peer))
					this.stop(round, room, room.epoch, "disconnected");
				this.release(round, room);
			},
		};
	}

	async stopFrom(round: string, id: string, identity: CaptureParticipant) {
		const room = this.rooms.get(round);
		const epoch = room?.epoch ?? room?.pendingStop?.epoch;
		if (
			room &&
			epoch?.id === id &&
			epoch.peers.some(
				(peer) =>
					peer.session === identity.session &&
					peer.actor.role === identity.role,
			)
		)
			await (room.epoch === epoch
				? this.stop(round, room, epoch, "stopped")
				: this.persistStop(round, room));
	}

	recheck(signal: { roundId: string } | { staffId: string }) {
		for (const [id, room] of this.rooms) {
			const epoch = room.epoch;
			if (
				!epoch ||
				!("roundId" in signal
					? signal.roundId === id
					: epoch.peers[1].actor.role === "panelist" &&
						epoch.peers[1].actor.staff.userId === signal.staffId)
			)
				continue;
			void this.store
				.check(id, epoch.id, epoch.peers[0].actor, epoch.peers[1].actor)
				.catch(() => {
					this.stop(id, room, epoch, "access");
				});
		}
	}

	async close() {
		this.stopping = true;
		clearInterval(this.timer);
		const closing: Promise<void>[] = [];
		for (const [round, room] of this.rooms) {
			if (room.epoch) this.stop(round, room, room.epoch, "restart");
			const pending = this.persistStop(round, room);
			if (pending) closing.push(pending);
			for (const peer of room.peers) peer.close();
		}
		await Promise.allSettled(closing);
	}

	private release(id: string, room: Room) {
		if (!room.peers.size && !room.opening && !room.pendingStop && !room.epoch)
			this.rooms.delete(id);
	}

	private stop(
		id: string,
		room: Room,
		epoch: Epoch,
		reason: CaptureStopReason,
	) {
		if (room.epoch !== epoch) return room.ended;
		room.epoch = undefined;
		epoch.cleanup();
		epoch.signal.abort();
		for (const stream of epoch.streams.values()) stream.stop();
		epoch.streams.clear();
		for (const peer of room.peers)
			peer.send({ type: "stopped", epoch: epoch.id, reason });
		const audioMs =
			epoch.transmitting === undefined
				? 0
				: Math.min(
						epoch.remainingMs,
						Math.ceil(performance.now() - epoch.transmitting),
					);
		room.pendingStop = { epoch, reason, duration: audioMs, retryAt: 0 };
		return this.persistStop(id, room);
	}

	private persistStop(id: string, room: Room) {
		const pending = room.pendingStop;
		if (!pending || room.ended) return room.ended;
		const ended = this.store.stop(
			id,
			pending.epoch.id,
			pending.reason,
			pending.duration,
		);
		room.ended = ended;
		void ended
			.then(
				() => {
					room.pendingStop = undefined;
				},
				() => {
					pending.retryAt = performance.now() + 2000;
				},
			)
			.finally(() => {
				room.ended = undefined;
				this.release(id, room);
			});
		return ended;
	}

	private tick() {
		const now = performance.now();
		for (const [id, room] of this.rooms) {
			const epoch = room.epoch;
			if (room.pendingStop && now >= room.pendingStop.retryAt)
				this.persistStop(id, room);
			if (!epoch) continue;
			if (now >= Math.min(epoch.deadline, epoch.authorizedUntil ?? Infinity))
				this.stop(id, room, epoch, "expired");
			else if (
				epoch.transmitting !== undefined &&
				now - epoch.transmitting >= epoch.remainingMs
			)
				this.stop(id, room, epoch, "limit");
		}
	}

	private state(room: Room, epoch: Epoch) {
		for (const peer of epoch.peers)
			peer.send({
				type: "state",
				epoch: epoch.id,
				phase: epoch.phase,
				agreed: epoch.agreed.has(peer),
				otherAgreed: epoch.agreed.has(
					peer === epoch.peers[0] ? epoch.peers[1] : epoch.peers[0],
				),
				microphone: epoch.two || peer.actor.role === "panelist",
			});
		for (const peer of room.peers) {
			if (!epoch.peers.includes(peer))
				peer.send({ type: "idle", occupied: true, shared: !epoch.two });
		}
	}

	private async request(id: string, room: Room, peer: Peer, shared: boolean) {
		if (
			this.stopping ||
			room.opening ||
			room.epoch ||
			peer.actor.role !== "panelist"
		)
			return;
		if (room.pendingStop) {
			try {
				await this.persistStop(id, room);
			} catch {
				peer.send({ type: "stopped", reason: "provider" });
				return;
			}
			if (room.opening || room.epoch || this.stopping) return;
		}

		const candidate = [...room.peers].find(
			(entry) => entry.actor.role === "candidate",
		);
		if (
			!candidate ||
			[...this.rooms.values()].filter((entry) => entry.epoch || entry.opening)
				.length >= maxRounds
		) {
			peer.send({
				type: "stopped",
				reason: candidate ? "capacity" : "disconnected",
			});
			return;
		}
		room.opening = true;
		try {
			const stored = await this.store.request(id, peer.actor);
			const epoch: Epoch = {
				id: stored.id,
				phase: "consent",
				two: !shared,
				offsetMs: 0,
				deadline: performance.now() + setupMs,
				peers: [candidate, peer],
				remainingMs: stored.remainingMs,
				transmitting: undefined,
				agreed: new Set(),
				ready: new Set(),
				streams: new Map(),
				signal: new AbortController(),
				renewing: false,
				starting: false,
				seen: [0, 0],
				cleanup: () => {},
			};
			for (const claimed of epoch.peers) {
				claimed.heartbeat = 0;
				claimed.frame = 0;
			}
			epoch.cleanup = bindCaptureFence(id, (reason) => {
				this.stop(id, room, epoch, reason);
			});
			room.epoch = epoch;
			if (this.stopping || !room.peers.has(peer) || !room.peers.has(candidate))
				this.stop(id, room, epoch, "disconnected");
			else this.state(room, epoch);
		} finally {
			room.opening = false;
			this.release(id, room);
		}
	}

	private async control(
		id: string,
		room: Room,
		peer: Peer,
		shared: boolean,
		command: ReturnType<typeof captureControlSchema.parse>,
	) {
		const epoch = room.epoch;
		if (command.type === "request") return this.request(id, room, peer, shared);
		if (command.type === "takeover") {
			if (epoch && !epoch.peers.includes(peer)) {
				const previous = epoch.peers.find(
					(entry) => entry.actor.role === peer.actor.role,
				);
				await this.store.read(id, peer.actor);
				if (room.epoch !== epoch || !room.peers.has(peer)) return;
				this.stop(id, room, epoch, "stopped");
				previous?.close();
			}
			return;
		}
		if (!epoch || epoch.id !== command.epoch || !epoch.peers.includes(peer))
			return;
		if (command.type === "stop") {
			this.stop(id, room, epoch, command.reason);
			return;
		}
		if (performance.now() >= epoch.deadline)
			return this.stop(id, room, epoch, "expired");
		if (command.type === "heartbeat") {
			if (command.sequence <= peer.heartbeat) return;
			peer.heartbeat = command.sequence;
			peer.receivedAt = performance.now();
			await this.renew(id, room, epoch);
		} else if (
			command.type === "agree" &&
			epoch.phase === "consent" &&
			!epoch.agreed.has(peer)
		) {
			await this.store.agree(id, epoch.id, peer.actor);
			if (room.epoch !== epoch || epoch.phase !== "consent") return;
			epoch.agreed.add(peer);
			this.state(room, epoch);
			if (epoch.agreed.size === 2) await this.prepare(id, room, epoch);
		} else if (command.type === "ready" && epoch.phase === "permission") {
			epoch.ready.add(peer);
			await this.start(id, room, epoch);
		}
	}

	private async renew(id: string, room: Room, epoch: Epoch) {
		const [candidate, panelist] = epoch.peers;
		if (
			epoch.renewing ||
			candidate.heartbeat <= epoch.seen[0] ||
			panelist.heartbeat <= epoch.seen[1]
		)
			return;
		const sequence = [candidate.heartbeat, panelist.heartbeat] as [
			number,
			number,
		];
		const deadline =
			Math.min(candidate.receivedAt, panelist.receivedAt) + captureLeaseMs;
		epoch.seen = sequence;
		epoch.renewing = true;
		try {
			await this.store.check(id, epoch.id, candidate.actor, panelist.actor);
			if (room.epoch !== epoch) return;
			if (
				performance.now() >=
				Math.min(deadline, epoch.deadline, epoch.authorizedUntil ?? Infinity)
			) {
				this.stop(id, room, epoch, "expired");
				return;
			}
			epoch.authorizedUntil = deadline;
			if (epoch.phase === "capturing") epoch.deadline = deadline;
			candidate.send({ type: "lease", epoch: epoch.id, sequence: sequence[0] });
			panelist.send({ type: "lease", epoch: epoch.id, sequence: sequence[1] });
			await this.start(id, room, epoch);
		} finally {
			epoch.renewing = false;
		}
	}

	private async prepare(id: string, room: Room, epoch: Epoch) {
		epoch.phase = "connecting";
		this.state(room, epoch);
		const sources: CaptureSource[] = epoch.two
			? ["candidate", "panelist"]
			: ["shared"];
		try {
			await Promise.all(
				sources.map(async (source) => {
					const stream = await this.openSpeech(
						source,
						{
							partial: (text) => {
								if (
									room.epoch === epoch &&
									epoch.phase === "capturing" &&
									performance.now() < epoch.deadline
								)
									epoch.peers[1].send({ type: "partial", source, text });
							},
							final: (item, startMs, endMs, text) => {
								const current = () =>
									room.epoch === epoch &&
									epoch.phase === "capturing" &&
									performance.now() < epoch.deadline;
								if (!current() || !text.trim()) return;
								void this.store
									.finalize(
										id,
										epoch.id,
										source,
										item,
										epoch.offsetMs + startMs,
										epoch.offsetMs + endMs,
										text,
										current,
									)
									.then((segment) => {
										if (segment === "limit") {
											this.stop(id, room, epoch, "limit");
											return;
										}
										if (segment && current())
											epoch.peers[1].send({ type: "segment", segment });
									})
									.catch(() => {
										this.stop(id, room, epoch, "provider");
									});
							},
							fail: (reason) => {
								this.stop(id, room, epoch, reason);
							},
						},
						epoch.signal.signal,
					);
					if (room.epoch === epoch) epoch.streams.set(source, stream);
					else stream.stop();
				}),
			);
		} catch {
			this.stop(id, room, epoch, "provider");
			return;
		}
		if (room.epoch !== epoch) return;
		epoch.phase = "permission";
		this.state(room, epoch);
	}

	private async start(id: string, room: Room, epoch: Epoch) {
		if (
			epoch.phase !== "permission" ||
			epoch.starting ||
			epoch.ready.size !== 2 ||
			!epoch.seen[0] ||
			!epoch.seen[1]
		)
			return;
		epoch.starting = true;
		await this.store.check(
			id,
			epoch.id,
			epoch.peers[0].actor,
			epoch.peers[1].actor,
		);
		epoch.offsetMs = await this.store.start(id, epoch.id);
		if (room.epoch !== epoch) return;
		const deadline = epoch.authorizedUntil ?? 0;
		if (performance.now() >= deadline)
			return this.stop(id, room, epoch, "expired");
		epoch.deadline = deadline;
		epoch.transmitting = performance.now();
		epoch.phase = "capturing";
		this.state(room, epoch);
	}

	private audio(id: string, room: Room, peer: Peer, frame: Uint8Array) {
		const epoch = room.epoch;
		if (epoch?.phase !== "capturing" || !epoch.peers.includes(peer)) return;
		if (performance.now() >= epoch.deadline)
			return this.stop(id, room, epoch, "expired");
		const source = epoch.two ? peer.actor.role : "shared";
		if (
			frame.byteLength !== captureFrameBytes ||
			(!epoch.two && peer.actor.role !== "panelist")
		)
			return this.stop(id, room, epoch, "backlog");
		const sequence = new DataView(frame.buffer, frame.byteOffset, 4).getUint32(
			0,
		);
		if (sequence <= peer.frame) return;
		const elapsed =
			performance.now() - (epoch.transmitting ?? performance.now());
		if (
			sequence !== peer.frame + 1 ||
			sequence * 20 > elapsed + 250 ||
			elapsed >= epoch.remainingMs
		)
			return this.stop(id, room, epoch, "backlog");
		peer.frame = sequence;
		if (!epoch.streams.get(source)?.send(frame.subarray(4)))
			return this.stop(id, room, epoch, "backlog");
	}
}
