import { BoxDecimator, ECHO_SAMPLE_RATE } from "./echo-reference.js";
import {
  PLAYBACK_SAMPLE_RATE,
  PREBUFFER_SAMPLES,
  PlaybackRingBuffer,
  RING_CAPACITY_SAMPLES,
} from "./jitter-buffer.js";

export { PLAYBACK_SAMPLE_RATE, PREBUFFER_SAMPLES, RING_CAPACITY_SAMPLES };
export const RMS_WINDOW_SAMPLES = 4800; // 200 ms at 24 kHz
/** The samples of one played_audio message: 20 ms at ECHO_SAMPLE_RATE. */
const PLAYED_AUDIO_SAMPLES = ECHO_SAMPLE_RATE / 50;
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
      type: "pause";
      turnId: number;
    }
  | {
      type: "resume";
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
    }
  | {
      type: "paused";
      turnId: number;
      playedSamples: number;
    }
  | {
      type: "pause_overflow";
      turnId: number;
    }
  | {
      /** The output of the worklet at ECHO_SAMPLE_RATE, also its silence (for the echo test). */
      type: "played_audio";
      samples: Float32Array;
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
  // A maximum of 1 pause_overflow message for each pause.
  private pauseOverflowPosted = false;
  private readonly echoDecimator = new BoxDecimator(PLAYBACK_SAMPLE_RATE / ECHO_SAMPLE_RATE);
  private playedAudio = new Float32Array(PLAYED_AUDIO_SAMPLES);
  private playedAudioCount = 0;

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

      if (msg.type === "pause") {
        this.ring.pauseTurn(msg.turnId);
        this.pauseOverflowPosted = false;
        const pausedMsg: PlaybackWorkletOutboundMessage = {
          type: "paused",
          turnId: msg.turnId,
          playedSamples: this.ring.getPlayedSamples(msg.turnId),
        };
        this.port.postMessage(pausedMsg);
        return;
      }

      if (msg.type === "resume") {
        this.ring.resumeTurn(msg.turnId);
        this.postStats();
        return;
      }

      if (msg.type === "drain") {
        this.ring.drainTurn(msg.turnId);
        return;
      }

      if (msg.type === "push") {
        const stored = this.ring.push(msg.turnId, msg.samples);
        if (!stored && this.ring.isPaused() && !this.pauseOverflowPosted) {
          this.pauseOverflowPosted = true;
          const overflowMsg: PlaybackWorkletOutboundMessage = {
            type: "pause_overflow",
            turnId: msg.turnId,
          };
          this.port.postMessage(overflowMsg);
        }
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

  private postPlayedAudio(output: Float32Array): void {
    for (const sample of this.echoDecimator.process(output)) {
      this.playedAudio[this.playedAudioCount] = sample;
      this.playedAudioCount += 1;
      if (this.playedAudioCount === PLAYED_AUDIO_SAMPLES) {
        const msg: PlaybackWorkletOutboundMessage = {
          type: "played_audio",
          samples: this.playedAudio,
        };
        this.port.postMessage(msg, [this.playedAudio.buffer]);
        this.playedAudio = new Float32Array(PLAYED_AUDIO_SAMPLES);
        this.playedAudioCount = 0;
      }
    }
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
    this.postPlayedAudio(channel0);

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
