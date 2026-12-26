import { MIC_FRAME_BYTES } from "@amadeus/protocol";
import {
  AdapterError,
  type VadSegmentEvent,
  type VadSegmenter,
  type VadSession,
} from "../adapters/types.js";
import {
  DEFAULT_SEGMENTER_CONFIG,
  VadHysteresisSegmenter,
  type SegmenterEvent,
} from "./segmenter.js";
import {
  decideEndOfTurn,
  requiredSilenceMs,
  type TurnPolicyConfig,
} from "./turn-policy.js";

const SAMPLE_RATE = 16_000;
const WINDOW_SAMPLES = 512;
const FRAME_SAMPLES = MIC_FRAME_BYTES / 2; // 320 samples (20 ms)

/**
 * Gives the newest end-of-turn score of the user turn, and gets the state of each VAD window.
 * All methods are synchronous: the frame path never waits for a score.
 */
export interface TurnScoreSource {
  /** The newest score from 0 to 1 that the turn is complete, or null for no score. */
  currentScore(): number | null;
  /** A silent window in the "speaking" state. silenceMs is the silence after the last voiced window. */
  onSilentWindow(silenceMs: number): void;
  /** A voiced window in the "speaking" state. */
  onVoicedWindow(): void;
  /** The speech segment ended (speech_end or reset). */
  onSpeechEnd(): void;
}

/** A source with no score. With it, the policy gives the fixed wait. */
export const NO_TURN_SCORE: TurnScoreSource = Object.freeze({
  currentScore: (): number | null => null,
  onSilentWindow: (): void => {},
  onVoicedWindow: (): void => {},
  onSpeechEnd: (): void => {},
});

export interface PolicyVadSegmenterOptions {
  readonly vadSession: VadSession;
  readonly policy: TurnPolicyConfig;
  readonly scoreSource: TurnScoreSource;
}

/** A score that is not a finite number from 0 to 1 counts as no score. */
function usableScore(score: number | null): number | null {
  if (score === null || !Number.isFinite(score) || score < 0 || score > 1) {
    return null;
  }
  return score;
}

/**
 * A VadSegmenter outside the vendor file. It gets the probability of each
 * 512-sample window from VadSession.probability, and it applies
 * decideEndOfTurn(silenceMs, score, policy) at each silent window of the
 * "speaking" state. The score is the newest value of the score source.
 * The window code and the event map are equal to SileroVadSegmenter.
 */
export class PolicyVadSegmenter implements VadSegmenter {
  readonly #vadSession: VadSession;
  readonly #policy: TurnPolicyConfig;
  readonly #scoreSource: TurnScoreSource;
  readonly #segmenter = new VadHysteresisSegmenter(DEFAULT_SEGMENTER_CONFIG);
  readonly #windowBuf = new Float32Array(WINDOW_SAMPLES);
  #bufferedSamples = 0;
  #opQueue: Promise<unknown> = Promise.resolve();
  #closed = false;
  #closePromise: Promise<void> | null = null;

  constructor(options: PolicyVadSegmenterOptions) {
    // Throws a RangeError for an invalid policy.
    requiredSilenceMs(null, options.policy);
    this.#vadSession = options.vadSession;
    this.#policy = options.policy;
    this.#scoreSource = options.scoreSource;
  }

  feedFrame(
    pcm16Frame640B: Uint8Array,
    seq: number,
  ): Promise<readonly VadSegmentEvent[]> {
    if (this.#closed) {
      return Promise.resolve([]);
    }
    if (pcm16Frame640B.byteLength !== MIC_FRAME_BYTES) {
      return Promise.reject(
        new AdapterError({
          stage: "vad",
          code: "bad_frame_size",
          message: `Expected ${MIC_FRAME_BYTES}-byte frame, got ${pcm16Frame640B.byteLength}`,
          retryable: false,
        }),
      );
    }

    const frameCopy = pcm16Frame640B.slice();
    const runTask = this.#opQueue.then(async (): Promise<readonly VadSegmentEvent[]> => {
      if (this.#closed) {
        return [];
      }
      const view = new DataView(
        frameCopy.buffer,
        frameCopy.byteOffset,
        frameCopy.byteLength,
      );
      const emitted: VadSegmentEvent[] = [];

      for (let i = 0; i < FRAME_SAMPLES; i += 1) {
        this.#windowBuf[this.#bufferedSamples] = view.getInt16(i * 2, true) / 32768;
        this.#bufferedSamples += 1;

        if (this.#bufferedSamples === WINDOW_SAMPLES) {
          this.#bufferedSamples = 0;
          const probability = await this.#vadSession.probability(this.#windowBuf);
          const segEvents = this.#pushWindow(probability);
          for (const ev of segEvents) {
            emitted.push(toVadSegmentEvent(ev, seq));
          }
        }
      }

      return emitted;
    });

    this.#opQueue = runTask.catch(() => {});
    return runTask;
  }

  reset(): void {
    this.#bufferedSamples = 0;
    this.#windowBuf.fill(0);
    this.#segmenter.reset();
    this.#vadSession.reset();
    this.#scoreSource.onSpeechEnd();
  }

  close(): Promise<void> {
    if (this.#closePromise === null) {
      this.#closed = true;
      this.#closePromise = (async () => {
        await this.#opQueue;
        await this.#vadSession.close();
      })();
    }
    return this.#closePromise;
  }

  /** Applies the policy to one window, then tells the source about the window. */
  #pushWindow(probability: number): SegmenterEvent[] {
    const score = usableScore(this.#scoreSource.currentScore());
    const events = this.#segmenter.push(
      probability,
      (silenceMs) => decideEndOfTurn(silenceMs, score, this.#policy) === "end",
    );

    if (events.some((ev) => ev.type === "speech_end")) {
      this.#scoreSource.onSpeechEnd();
    } else if (this.#segmenter.state === "speaking") {
      if (probability >= this.#segmenter.config.offsetThreshold) {
        this.#scoreSource.onVoicedWindow();
      } else {
        this.#scoreSource.onSilentWindow(this.#segmenter.silenceMs);
      }
    }
    return events;
  }
}

/** The event map of SileroVadSegmenter. */
function toVadSegmentEvent(ev: SegmenterEvent, seq: number): VadSegmentEvent {
  if (ev.type === "speech_start") {
    return {
      type: "speech_confirm",
      seq,
      startSeq: Math.floor(ev.startMs / 20),
    };
  }
  const endSample = Math.max(1, Math.round((ev.endMs * SAMPLE_RATE) / 1000));
  return {
    type: "speech_end",
    seq,
    t0Seq: Math.floor((endSample - 1) / FRAME_SAMPLES),
    vadEndMs: ev.vadEndMs,
  };
}
