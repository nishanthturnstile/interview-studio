/* global AudioWorkletProcessor, currentTime, registerProcessor, sampleRate */

class StudioMicrophone extends AudioWorkletProcessor {
	buffer = new ArrayBuffer(964);
	view = new DataView(this.buffer);
	samples = 0;
	phase = 0;
	frame = 0;
	deadline = 0;
	outstanding = 0;
	backlog = false;
	sum = 0;
	count = 0;

	constructor() {
		super();
		this.port.onmessage = ({ data }) => {
			if (data === "ack") {
				this.outstanding = Math.max(0, this.outstanding - 1);
				return;
			}
			this.deadline = data;
			if (!data) this.samples = 0;
		};
	}

	process(inputs) {
		if (this.backlog || currentTime >= this.deadline) {
			this.samples = 0;
			this.sum = 0;
			this.count = 0;
			this.phase = 0;
			return true;
		}
		const channels = inputs[0];
		if (!channels?.length) return true;
		for (let index = 0; index < channels[0].length; index++) {
			let sample = 0;
			for (const channel of channels) sample += channel[index];
			this.sum += sample / channels.length;
			this.count++;
			this.phase += 24_000;
			while (this.phase >= sampleRate) {
				this.phase -= sampleRate;
				const value = Math.max(-1, Math.min(1, this.sum / this.count));
				this.view.setInt16(4 + 2 * this.samples, value * 32767, true);
				if (++this.samples === 480) {
					if (this.outstanding >= 12) {
						this.backlog = true;
						this.port.postMessage("backlog");
						return true;
					}
					this.outstanding++;
					this.view.setUint32(0, ++this.frame);
					this.port.postMessage(this.buffer, [this.buffer]);
					this.buffer = new ArrayBuffer(964);
					this.view = new DataView(this.buffer);
					this.samples = 0;
				}
			}
			if (this.phase < 24_000) {
				this.sum = 0;
				this.count = 0;
			}
		}
		return true;
	}
}

registerProcessor("studio-microphone", StudioMicrophone);
