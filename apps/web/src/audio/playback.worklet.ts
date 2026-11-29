export const PLAYBACK_SAMPLE_RATE = 24000;
export const RING_CAPACITY_SAMPLES = 48000; // 2,000 ms at 24 kHz
export const PREBUFFER_SAMPLES = 1440; // 60 ms (3 x 20 ms frames)
export const RMS_WINDOW_SAMPLES = 4800; // 200 ms at 24 kHz
const MIN_RMS_DB = -160;

export type PlaybackWorkletInboundMessage =
  | {
      type: "push";
      turnId: number;
      samples: Float32Array;
    }
  | {
      type: "flush";
      turnId: number | null;
    }
  | {
      type: "stop";
    };

export type PlaybackWorkletOutboundMessage = {
  type: "stats";
  turnId: number | null;
  bufferedSamples: number;
  playedSamples: number;
  underruns: number;
  overflows: number;
  windowRmsDb: number;
  maxWindowRmsDb: number;
};

class PlaybackProcessor extends AudioWorkletProcessor {
  private readonly ring = new Float32Array(RING_CAPACITY_SAMPLES);
  private readIdx = 0;
  private writeIdx = 0;
  private bufferedSamples = 0;
  private primed = false;

  private activeTurnId: number | null = null;
  private readonly playedSamplesByTurn = new Map<number, number>();
  private underruns = 0;
  private overflows = 0;

  private windowSumSq = 0;
  private windowCount = 0;
  private lastWindowRmsDb = MIN_RMS_DB;
  private maxWindowRmsDb = MIN_RMS_DB;
  private stopped = false;

  constructor(options?: AudioWorkletNodeOptions) {
    super(options);
    this.port.onmessage = (event: MessageEvent<PlaybackWorkletInboundMessage>) => {
      const msg = event.data;
      if (!msg) {
        return;
      }

      if (msg.type === "stop") {
        this.stopped = true;
        this.clearRing();
        this.postStats();
        return;
      }

      if (msg.type === "flush") {
        this.flushTurn(msg.turnId);
        this.postStats();
        return;
      }

      if (msg.type === "push") {
        if (msg.turnId !== this.activeTurnId) {
          this.flushTurn(msg.turnId);
        }
        this.pushSamples(msg.samples);
      }
    };
  }

  private clearRing(): void {
    this.readIdx = 0;
    this.writeIdx = 0;
    this.bufferedSamples = 0;
    this.primed = false;
  }

  private flushTurn(turnId: number | null): void {
    this.clearRing();
    this.activeTurnId = turnId;
    if (turnId !== null && !this.playedSamplesByTurn.has(turnId)) {
      this.playedSamplesByTurn.set(turnId, 0);
    }
  }

  private pushSamples(samples: Float32Array): void {
    const incoming = samples.length;
    if (incoming === 0) {
      return;
    }

    if (incoming >= RING_CAPACITY_SAMPLES) {
      this.overflows += 1;
      this.clearRing();
      const tail = samples.subarray(incoming - RING_CAPACITY_SAMPLES);
      this.ring.set(tail, 0);
      this.writeIdx = 0;
      this.bufferedSamples = RING_CAPACITY_SAMPLES;
      return;
    }

    if (this.bufferedSamples + incoming > RING_CAPACITY_SAMPLES) {
      const dropCount = this.bufferedSamples + incoming - RING_CAPACITY_SAMPLES;
      this.readIdx = (this.readIdx + dropCount) % RING_CAPACITY_SAMPLES;
      this.bufferedSamples -= dropCount;
      this.overflows += 1;
    }

    const firstPart = Math.min(incoming, RING_CAPACITY_SAMPLES - this.writeIdx);
    this.ring.set(samples.subarray(0, firstPart), this.writeIdx);
    if (firstPart < incoming) {
      this.ring.set(samples.subarray(firstPart), 0);
    }
    this.writeIdx = (this.writeIdx + incoming) % RING_CAPACITY_SAMPLES;
    this.bufferedSamples += incoming;
  }

  private getCurrentPlayedSamples(): number {
    if (this.activeTurnId === null) {
      return 0;
    }
    return this.playedSamplesByTurn.get(this.activeTurnId) ?? 0;
  }

  private addPlayedSamples(count: number): void {
    if (this.activeTurnId === null || count <= 0) {
      return;
    }
    const prev = this.playedSamplesByTurn.get(this.activeTurnId) ?? 0;
    this.playedSamplesByTurn.set(this.activeTurnId, prev + count);
  }

  private postStats(): void {
    const msg: PlaybackWorkletOutboundMessage = {
      type: "stats",
      turnId: this.activeTurnId,
      bufferedSamples: this.bufferedSamples,
      playedSamples: this.getCurrentPlayedSamples(),
      underruns: this.underruns,
      overflows: this.overflows,
      windowRmsDb: this.lastWindowRmsDb,
      maxWindowRmsDb: this.maxWindowRmsDb,
    };
    this.port.postMessage(msg);
  }

  override process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    if (this.stopped) {
      return false;
    }

    const output = outputs[0];
    const channel0 = output?.[0];
    if (!channel0) {
      return true;
    }

    const quantumLength = channel0.length;

    if (!this.primed && this.bufferedSamples >= PREBUFFER_SAMPLES) {
      this.primed = true;
    }

    let consumed = 0;
    if (!this.primed) {
      channel0.fill(0);
    } else if (this.bufferedSamples >= quantumLength) {
      for (let i = 0; i < quantumLength; i++) {
        channel0[i] = this.ring[this.readIdx] ?? 0;
        this.readIdx = (this.readIdx + 1) % RING_CAPACITY_SAMPLES;
      }
      this.bufferedSamples -= quantumLength;
      consumed = quantumLength;
    } else {
      for (let i = 0; i < this.bufferedSamples; i++) {
        channel0[i] = this.ring[this.readIdx] ?? 0;
        this.readIdx = (this.readIdx + 1) % RING_CAPACITY_SAMPLES;
      }
      channel0.fill(0, this.bufferedSamples);
      consumed = this.bufferedSamples;
      this.bufferedSamples = 0;
      this.primed = false;
      this.underruns += 1;
    }

    // Mirror mono output across any extra output channels.
    if (output && output.length > 1) {
      for (let ch = 1; ch < output.length; ch++) {
        output[ch]?.set(channel0);
      }
    }

    if (consumed > 0) {
      this.addPlayedSamples(consumed);
    }

    for (let i = 0; i < quantumLength; i++) {
      const s = channel0[i] ?? 0;
      this.windowSumSq += s * s;
    }
    this.windowCount += quantumLength;

    if (this.windowCount >= RMS_WINDOW_SAMPLES) {
      const rms = Math.sqrt(this.windowSumSq / this.windowCount);
      const rmsDb = rms > 1e-8 ? 20 * Math.log10(rms) : MIN_RMS_DB;
      this.lastWindowRmsDb = rmsDb;
      if (rmsDb > this.maxWindowRmsDb) {
        this.maxWindowRmsDb = rmsDb;
      }
      this.windowSumSq = 0;
      this.windowCount = 0;
      this.postStats();
    }

    return true;
  }
}

registerProcessor("playback-processor", PlaybackProcessor);
