import {
  PLAYBACK_SAMPLE_RATE,
  PREBUFFER_SAMPLES,
  PlaybackRingBuffer,
  RING_CAPACITY_SAMPLES,
} from "./jitter-buffer.js";

export { PLAYBACK_SAMPLE_RATE, PREBUFFER_SAMPLES, RING_CAPACITY_SAMPLES };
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
      type: "drain";
      turnId: number;
    }
  | {
      type: "interrupt";
      turnId: number;
    }
  | {
      type: "stop";
    };

export type PlaybackWorkletOutboundMessage =
  | {
      type: "stats";
      turnId: number | null;
      bufferedSamples: number;
      playedSamples: number;
      underruns: number;
      overflows: number;
      windowRmsDb: number;
      maxWindowRmsDb: number;
    }
  | {
      type: "interrupted";
      turnId: number;
      playedSamples: number;
    };

class PlaybackProcessor extends AudioWorkletProcessor {
  private readonly ring = new PlaybackRingBuffer(
    RING_CAPACITY_SAMPLES,
    PREBUFFER_SAMPLES,
  );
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
        this.ring.clearRing();
        this.postStats();
        return;
      }

      if (msg.type === "flush") {
        this.ring.flushTurn(msg.turnId);
        this.postStats();
        return;
      }

      if (msg.type === "interrupt") {
        const playedSamples = this.ring.interruptTurn(msg.turnId);
        const interruptedMsg: PlaybackWorkletOutboundMessage = {
          type: "interrupted",
          turnId: msg.turnId,
          playedSamples,
        };
        this.port.postMessage(interruptedMsg);
        this.postStats();
        return;
      }

      if (msg.type === "drain") {
        this.ring.drainTurn(msg.turnId);
        return;
      }

      if (msg.type === "push") {
        this.ring.push(msg.turnId, msg.samples);
      }
    };
  }

  private postStats(): void {
    const stats = this.ring.getStats();
    const msg: PlaybackWorkletOutboundMessage = {
      type: "stats",
      turnId: stats.turnId,
      bufferedSamples: stats.bufferedSamples,
      playedSamples: stats.playedSamples,
      underruns: stats.underruns,
      overflows: stats.overflows,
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
    const consumed = this.ring.renderQuantum(channel0);

    if (output && output.length > 1) {
      for (let ch = 1; ch < output.length; ch++) {
        output[ch]?.set(channel0);
      }
    }

    for (let i = 0; i < quantumLength; i++) {
      const s = channel0[i] ?? 0;
      this.windowSumSq += s * s;
    }
    this.windowCount += quantumLength;

    let postedStats = false;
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
      postedStats = true;
    }

    if (!postedStats && consumed > 0) {
      const stats = this.ring.getStats();
      if (
        stats.bufferedSamples === 0 &&
        this.ring.isDrainedTurn(stats.turnId)
      ) {
        this.postStats();
      }
    }

    return true;
  }
}

registerProcessor("playback-processor", PlaybackProcessor);
