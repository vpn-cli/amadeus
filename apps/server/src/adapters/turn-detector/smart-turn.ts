// The Smart Turn v3.2 turn detector: an audio model gives the probability that the user turn is complete.
// The adapter implements TurnDetectorAdapter of adapters/types.ts with no change of the contract.
//
// - capabilities.audio is true, so the runtime calls push with the pre-roll frames and the mic frames of the turn.
// - push only copies samples into a ring of the last 8 s (128000 samples at 16 kHz). It does no feature
//   work and no inference.
// - score gives the probability of the model for the samples of the turn at the time of the call.
//   It does not read the transcript or silenceMs.
// - The audio preparation and the inference run in 1 worker thread of the process (smart-turn-host.ts).
import type { TurnDetectorAdapter, TurnDetectorCapabilities, TurnDetectorInput, TurnDetectorSession } from "../types.js";
import { turnDetectorAbortError, turnDetectorError } from "./errors.js";
import type { SmartTurnScoreHost, SmartTurnScoreResult } from "./smart-turn-host.js";

export const SMART_TURN_ADAPTER_NAME = "smart-turn";

/** The maximum time that open() waits for the check of the model file and the model load, in ms. */
export const SMART_TURN_OPEN_TIMEOUT_MS = 5000;

/** The samples that the model reads: the last 8 s at 16 kHz. */
const RING_SAMPLES = 128_000;
/** One mic frame: 640 B PCM16LE mono 16 kHz, 20 ms. */
const FRAME_BYTES = 640;
const FRAME_SAMPLES = FRAME_BYTES / 2;

export interface SmartTurnTurnDetectorOptions {
  /** The shared host of the worker thread. */
  readonly host: SmartTurnScoreHost;
}

export class SmartTurnTurnDetectorAdapter implements TurnDetectorAdapter {
  readonly name = SMART_TURN_ADAPTER_NAME;
  readonly capabilities: TurnDetectorCapabilities = Object.freeze({ audio: true });
  readonly #host: SmartTurnScoreHost;

  constructor(options: SmartTurnTurnDetectorOptions) {
    this.#host = options.host;
  }

  /**
   * Waits for the worker and the model, for a maximum of SMART_TURN_OPEN_TIMEOUT_MS. A failure or the
   * limit rejects with turn_detector_error. The limit does not stop the load: the shared worker stays,
   * and a later open() can use it.
   */
  async open(): Promise<TurnDetectorSession> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(turnDetectorError(`The Smart Turn detector did not open in ${SMART_TURN_OPEN_TIMEOUT_MS} ms.`));
      }, SMART_TURN_OPEN_TIMEOUT_MS);
    });
    try {
      // The race also handles a rejection of ready() that comes after the limit.
      await Promise.race([this.#host.ready(), limit]);
    } finally {
      clearTimeout(timer);
    }
    return new SmartTurnTurnDetectorSession(this.#host);
  }
}

export class SmartTurnTurnDetectorSession implements TurnDetectorSession {
  readonly #host: SmartTurnScoreHost;
  readonly #ring = new Int16Array(RING_SAMPLES);
  /** The index of the oldest sample in the ring. */
  #start = 0;
  #count = 0;
  #turnId: number | null = null;
  #lastResult: SmartTurnScoreResult | null = null;
  #closed = false;

  constructor(host: SmartTurnScoreHost) {
    this.#host = host;
  }

  /** The count of samples of the turn in the ring: 0 to 128000. */
  get sampleCount(): number {
    return this.#count;
  }

  /** The result of the last score call that the host completed, or null. */
  get lastResult(): SmartTurnScoreResult | null {
    return this.#lastResult;
  }

  /**
   * Clears the samples at the start of a new turn. A second speech start of the same turn keeps them:
   * with the audio before the pause, the model finds an incomplete turn more often
   * (docs/smart-turn-adapter.md, section "Audio of a turn with a pause"). The runtime then pushes
   * only the frames that the session does not have.
   */
  startTurn(turnId: number): void {
    if (turnId === this.#turnId) {
      return;
    }
    this.#turnId = turnId;
    this.#start = 0;
    this.#count = 0;
  }

  /** Copies 1 frame of 640 B PCM16LE into the ring. Another length throws turn_detector_error. */
  push(pcm16Frame640B: Uint8Array): void {
    if (pcm16Frame640B.byteLength !== FRAME_BYTES) {
      throw turnDetectorError(
        `A Smart Turn frame has ${pcm16Frame640B.byteLength} bytes, not ${FRAME_BYTES} bytes.`,
      );
    }
    if (this.#closed) {
      return;
    }
    const view = new DataView(pcm16Frame640B.buffer, pcm16Frame640B.byteOffset, FRAME_BYTES);
    const ring = this.#ring;
    for (let i = 0; i < FRAME_SAMPLES; i += 1) {
      const value = view.getInt16(2 * i, true);
      if (this.#count < RING_SAMPLES) {
        ring[(this.#start + this.#count) % RING_SAMPLES] = value;
        this.#count += 1;
      } else {
        ring[this.#start] = value;
        this.#start = (this.#start + 1) % RING_SAMPLES;
      }
    }
  }

  /** A copy of the samples of the ring, oldest first. */
  samples(): Int16Array {
    const out = new Int16Array(this.#count);
    const firstPart = Math.min(this.#count, RING_SAMPLES - this.#start);
    out.set(this.#ring.subarray(this.#start, this.#start + firstPart), 0);
    out.set(this.#ring.subarray(0, this.#count - firstPart), firstPart);
    return out;
  }

  /**
   * Gives element 0 of the model logits for the samples at the time of the call, or null with no sample.
   * It does not read the transcript or silenceMs of the input.
   */
  async score(_input: TurnDetectorInput, signal: AbortSignal): Promise<number | null> {
    if (signal.aborted) {
      throw turnDetectorAbortError(signal);
    }
    if (this.#closed) {
      throw turnDetectorError("The Smart Turn session is closed.");
    }
    if (this.#count === 0) {
      return null;
    }
    const result = await this.#host.score(this, this.samples(), signal);
    this.#lastResult = result;
    return result.probability;
  }

  /** Clears the samples. The host and its worker stay for the other calls. */
  close(): Promise<void> {
    this.#closed = true;
    this.#start = 0;
    this.#count = 0;
    return Promise.resolve();
  }
}
