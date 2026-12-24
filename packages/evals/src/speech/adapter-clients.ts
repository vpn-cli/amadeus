import type {
  AdapterClock,
  AdapterScheduler,
  SttAdapter,
  SttEvent,
  SttSession,
  TtsAdapter,
  TtsAudioChunk,
  TtsSession,
} from "@amadeus/server/src/adapters/types.js";
import type { ClipTranscriber, TextSynthesizer } from "./round-trip.js";

/** One STT frame: 20 ms of mono PCM16 at 16 kHz (640 bytes). */
export const SPEECH_FRAME_SAMPLES = 320;
export const SPEECH_FRAME_MS = 20;
/** The speed of the audio to the STT, as a multiple of real time. 1 is real time. 0 is no wait. */
export const DEFAULT_SPEECH_PACE = 1;
export const DEFAULT_STT_FINAL_TIMEOUT_MS = 10_000;
export const DEFAULT_STT_KEEPALIVE_MS = 5_000;
export const DEFAULT_TTS_AUDIO_TIMEOUT_MS = 30_000;

const FRAME_BYTES = SPEECH_FRAME_SAMPLES * 2;

export interface SpeechClientTimeOptions {
  readonly clock?: AdapterClock;
  readonly scheduler?: AdapterScheduler;
}

export interface SttClipTranscriberOptions extends SpeechClientTimeOptions {
  readonly pace?: number;
  readonly finalTimeoutMs?: number;
  readonly keepAliveMs?: number;
}

export interface TtsTextSynthesizerOptions extends SpeechClientTimeOptions {
  readonly audioTimeoutMs?: number;
}

const performanceClock: AdapterClock = { now: () => performance.now() };

/** A plain `setTimeout` scheduler. Its timers have no `unref`, so a wait keeps the process alive. */
const timeoutScheduler: AdapterScheduler = {
  schedule(delayMs, callback) {
    const handle = setTimeout(callback, Math.max(0, delayMs));
    return () => clearTimeout(handle);
  },
};

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.name === "AbortError") {
    return reason;
  }
  const error = new Error("The operation was aborted.", { cause: reason });
  error.name = "AbortError";
  return error;
}

/** A promise that rejects with an `AbortError` when `signal` aborts, and a function that removes the listener. */
function abortPromise(signal: AbortSignal): { readonly promise: Promise<never>; readonly dispose: () => void } {
  let listener: (() => void) | null = null;
  const promise = new Promise<never>((_, reject) => {
    if (signal.aborted) {
      reject(abortError(signal));
      return;
    }
    listener = () => reject(abortError(signal));
    signal.addEventListener("abort", listener, { once: true });
  });
  promise.catch(() => {});
  return {
    promise,
    dispose: () => {
      if (listener !== null) {
        signal.removeEventListener("abort", listener);
      }
    },
  };
}

/** Waits `ms` on the scheduler. Rejects with an `AbortError` and cancels the timer when `signal` aborts. */
function sleep(scheduler: AdapterScheduler, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError(signal));
      return;
    }
    const onAbort = (): void => {
      cancel();
      reject(abortError(signal));
    };
    const cancel = scheduler.schedule(ms, () => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Mono PCM16 samples as 640 B PCM16LE frames. Zeros fill the end of the last frame. Each frame has its own buffer. */
function toFrames(samples16k: Int16Array): Uint8Array[] {
  const frames: Uint8Array[] = [];
  for (let start = 0; start < samples16k.length; start += SPEECH_FRAME_SAMPLES) {
    const frame = new Uint8Array(FRAME_BYTES);
    const view = new DataView(frame.buffer);
    const end = Math.min(start + SPEECH_FRAME_SAMPLES, samples16k.length);
    for (let i = start; i < end; i += 1) {
      view.setInt16((i - start) * 2, samples16k[i] ?? 0, true);
    }
    frames.push(frame);
  }
  return frames;
}

/** The rule of `joinTextParts` of the app: trim each text, drop empty texts, join with one space. */
function joinTexts(parts: readonly string[]): string {
  return parts
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .join(" ");
}

function nonNegative(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite number of 0 or more, got ${value}.`);
  }
  return value;
}

interface TurnListener {
  onEvent(event: SttEvent): void;
  onFailure(error: unknown): void;
}

/** One open STT session, with one reader of its events for all turns. */
interface OpenSttSession {
  readonly session: SttSession;
  listener: TurnListener | null;
  failure: { readonly error: unknown } | null;
  discarded: boolean;
}

/**
 * A `ClipTranscriber` on an `SttAdapter` of the server. Each `transcribe` call is one turn on one
 * call-scoped session. The client sends the audio at a set pace and sends KeepAlive between calls.
 */
export class SttClipTranscriber implements ClipTranscriber {
  readonly name: string;
  readonly #adapter: SttAdapter;
  readonly #clock: AdapterClock;
  readonly #scheduler: AdapterScheduler;
  readonly #pace: number;
  readonly #finalTimeoutMs: number;
  readonly #keepAliveMs: number;
  readonly #closeController = new AbortController();
  #open: OpenSttSession | null = null;
  #nextTurnId = 1;
  #busy = false;
  #closed = false;
  #cancelKeepAlive: (() => void) | null = null;

  constructor(adapter: SttAdapter, options: SttClipTranscriberOptions = {}) {
    this.#adapter = adapter;
    this.name = adapter.name;
    this.#clock = options.clock ?? performanceClock;
    this.#scheduler = options.scheduler ?? timeoutScheduler;
    this.#pace = nonNegative("pace", options.pace ?? DEFAULT_SPEECH_PACE);
    this.#finalTimeoutMs = nonNegative("finalTimeoutMs", options.finalTimeoutMs ?? DEFAULT_STT_FINAL_TIMEOUT_MS);
    this.#keepAliveMs = nonNegative("keepAliveMs", options.keepAliveMs ?? DEFAULT_STT_KEEPALIVE_MS);
  }

  async transcribe(samples16k: Int16Array, signal: AbortSignal): Promise<string> {
    if (samples16k.length === 0) {
      throw new RangeError("The clip has no samples.");
    }
    if (this.#closed) {
      throw new Error(`The STT client ${this.name} is closed.`);
    }
    if (this.#busy) {
      throw new Error(`The STT client ${this.name} does one call at a time.`);
    }
    if (signal.aborted) {
      throw abortError(signal);
    }
    this.#busy = true;
    this.#stopKeepAlive();
    const callSignal = AbortSignal.any([signal, this.#closeController.signal]);
    let open: OpenSttSession | null = null;
    try {
      open = await this.#session(callSignal);
      const text = await this.#turn(open, samples16k, callSignal);
      return text;
    } catch (error) {
      if (open !== null) {
        await this.#discard(open);
      }
      throw error;
    } finally {
      this.#busy = false;
      this.#startKeepAlive();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#stopKeepAlive();
    this.#closeController.abort();
    const open = this.#open;
    if (open !== null) {
      await this.#discard(open);
    }
  }

  async #session(signal: AbortSignal): Promise<OpenSttSession> {
    const current = this.#open;
    if (current !== null) {
      const failure = current.failure;
      if (failure !== null) {
        // The session failed between 2 calls. This call gives the failure, and the next call opens a new session.
        await this.#discard(current);
        throw failure.error;
      }
      return current;
    }
    const session = await this.#adapter.open({ sampleRate: 16000, channels: 1, encoding: "linear16" });
    const open: OpenSttSession = { session, listener: null, failure: null, discarded: false };
    this.#open = open;
    void this.#readEvents(open);
    if (signal.aborted) {
      await this.#discard(open);
      throw abortError(signal);
    }
    return open;
  }

  /** Reads `session.events` for the life of the session, and gives each event to the turn in progress. */
  async #readEvents(open: OpenSttSession): Promise<void> {
    const iterator = open.session.events[Symbol.asyncIterator]();
    for (;;) {
      let result: IteratorResult<SttEvent>;
      try {
        result = await iterator.next();
      } catch (error) {
        this.#fail(open, error);
        return;
      }
      if (result.done === true) {
        this.#fail(open, new Error(`The events of the STT session ${this.name} ended before the final transcript.`));
        return;
      }
      const event = result.value;
      if (event.type === "error" && open.listener === null) {
        this.#fail(open, event.error);
        continue;
      }
      open.listener?.onEvent(event);
    }
  }

  #fail(open: OpenSttSession, error: unknown): void {
    if (open.failure === null) {
      open.failure = { error };
    }
    open.listener?.onFailure(error);
  }

  async #turn(open: OpenSttSession, samples16k: Int16Array, signal: AbortSignal): Promise<string> {
    const turnId = this.#nextTurnId;
    this.#nextTurnId += 1;
    const frames = toFrames(samples16k);
    // Stops the frame pushes when the call stops for a different reason (for example an STT error event).
    const turnController = new AbortController();
    const turnSignal = AbortSignal.any([signal, turnController.signal]);
    const aborted = abortPromise(signal);
    let cancelTimeout: (() => void) | null = null;

    const result = new Promise<string>((resolve, reject) => {
      const parts: string[] = [];
      open.listener = {
        onEvent: (event) => {
          if (event.type === "error") {
            reject(event.error);
            return;
          }
          if (event.type !== "final" || event.turnId !== turnId) {
            return;
          }
          parts.push(event.text);
          if (event.fromFinalize) {
            resolve(joinTexts(parts));
          }
        },
        onFailure: (error) => reject(error),
      };
    });
    result.catch(() => {});
    // Rejects when the turn fails. A result that comes before the pushes end does not stop the pushes.
    const failed = result.then(() => new Promise<never>(() => {}));
    failed.catch(() => {});

    try {
      open.session.startTurn(turnId);
      await Promise.race([this.#pushFrames(open.session, frames, turnSignal), aborted.promise, failed]);

      let finalized: Promise<void>;
      try {
        finalized = open.session.finalize(turnId);
      } catch (error) {
        finalized = Promise.reject(error);
      }
      let rejectTimeout: (error: Error) => void = () => {};
      const timedOut = new Promise<never>((_, reject) => {
        rejectTimeout = reject;
      });
      timedOut.catch(() => {});
      cancelTimeout = this.#scheduler.schedule(this.#finalTimeoutMs, () => {
        rejectTimeout(
          new Error(
            `The STT ${this.name} timed out: no final transcript of turn ${turnId} in ${this.#finalTimeoutMs} ms after finalize.`,
          ),
        );
      });
      // A failed finalize rejects the call. A finalize that resolves later than the final event has no effect.
      const finalizeFailed = finalized.then(() => new Promise<never>(() => {}));
      finalizeFailed.catch(() => {});
      return await Promise.race([result, timedOut, aborted.promise, finalizeFailed]);
    } finally {
      cancelTimeout?.();
      aborted.dispose();
      turnController.abort();
      open.listener = null;
    }
  }

  /** Pushes frame `i` when `clock.now() - t0 >= i * 20 / pace`. With pace 0, pushes all frames with no timer. */
  async #pushFrames(session: SttSession, frames: readonly Uint8Array[], signal: AbortSignal): Promise<void> {
    const t0 = this.#clock.now();
    for (let i = 0; i < frames.length; i += 1) {
      if (this.#pace > 0) {
        const waitMs = (i * SPEECH_FRAME_MS) / this.#pace - (this.#clock.now() - t0);
        if (waitMs > 0) {
          await sleep(this.#scheduler, waitMs, signal);
        }
      }
      if (signal.aborted) {
        throw abortError(signal);
      }
      const frame = frames[i];
      if (frame !== undefined) {
        session.push(frame);
      }
    }
  }

  async #discard(open: OpenSttSession): Promise<void> {
    if (this.#open === open) {
      this.#open = null;
    }
    open.listener = null;
    if (open.discarded) {
      return;
    }
    open.discarded = true;
    await open.session.close();
  }

  #startKeepAlive(): void {
    if (this.#closed || this.#keepAliveMs === 0 || this.#open === null || this.#cancelKeepAlive !== null) {
      return;
    }
    const open = this.#open;
    const tick = (): void => {
      this.#cancelKeepAlive = null;
      if (this.#closed || this.#busy || this.#open !== open) {
        return;
      }
      open.session.keepAlive?.();
      this.#cancelKeepAlive = this.#scheduler.schedule(this.#keepAliveMs, tick);
    };
    this.#cancelKeepAlive = this.#scheduler.schedule(this.#keepAliveMs, tick);
  }

  #stopKeepAlive(): void {
    this.#cancelKeepAlive?.();
    this.#cancelKeepAlive = null;
  }
}

/** Joins PCM16LE chunks to samples. Drops one odd byte at the end. */
function joinPcm16(chunks: readonly Uint8Array[]): Int16Array {
  const totalBytes = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const samples = new Int16Array(Math.floor(totalBytes / 2));
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = view.getInt16(i * 2, true);
  }
  return samples;
}

/**
 * A `TextSynthesizer` on a `TtsAdapter` of the server. Each `synthesize` call is one turn on one
 * call-scoped session. The result is mono PCM16 at 24 kHz. The client never sends KeepAlive to the TTS.
 */
export class TtsTextSynthesizer implements TextSynthesizer {
  readonly name: string;
  readonly #adapter: TtsAdapter;
  readonly #scheduler: AdapterScheduler;
  readonly #audioTimeoutMs: number;
  readonly #closeController = new AbortController();
  #session: TtsSession | null = null;
  #nextTurnId = 1;
  #busy = false;
  #closed = false;

  constructor(adapter: TtsAdapter, options: TtsTextSynthesizerOptions = {}) {
    this.#adapter = adapter;
    this.name = adapter.name;
    this.#scheduler = options.scheduler ?? timeoutScheduler;
    this.#audioTimeoutMs = nonNegative("audioTimeoutMs", options.audioTimeoutMs ?? DEFAULT_TTS_AUDIO_TIMEOUT_MS);
  }

  async synthesize(text: string, signal: AbortSignal): Promise<Int16Array> {
    if (text.trim() === "") {
      throw new RangeError("The text has no words.");
    }
    if (this.#closed) {
      throw new Error(`The TTS client ${this.name} is closed.`);
    }
    if (this.#busy) {
      throw new Error(`The TTS client ${this.name} does one call at a time.`);
    }
    if (signal.aborted) {
      throw abortError(signal);
    }
    this.#busy = true;
    const callSignal = AbortSignal.any([signal, this.#closeController.signal]);
    let session: TtsSession | null = null;
    try {
      session = await this.#open();
      if (callSignal.aborted) {
        throw abortError(callSignal);
      }
      return await this.#turn(session, text, callSignal);
    } catch (error) {
      if (session !== null) {
        await this.#discard(session);
      }
      throw error;
    } finally {
      this.#busy = false;
    }
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#closeController.abort();
    const session = this.#session;
    if (session !== null) {
      await this.#discard(session);
    }
  }

  async #open(): Promise<TtsSession> {
    if (this.#session === null) {
      this.#session = await this.#adapter.open({ sampleRate: 24000, channels: 1, encoding: "linear16" });
    }
    return this.#session;
  }

  async #turn(session: TtsSession, text: string, signal: AbortSignal): Promise<Int16Array> {
    const turnId = this.#nextTurnId;
    this.#nextTurnId += 1;
    // `turnSignal` of rule T-2: it aborts when `signal` aborts and when the audio times out.
    const turnController = new AbortController();
    let failure: Error | null = null;
    let wakeUp: (() => void) | null = null;
    const stopped = new Promise<void>((resolve) => {
      wakeUp = resolve;
    });
    const stop = (error: Error): void => {
      failure ??= error;
      wakeUp?.();
      turnController.abort(error);
    };
    const onAbort = (): void => stop(abortError(signal));
    let cancelTimeout: (() => void) | null = null;

    try {
      if (signal.aborted) {
        throw abortError(signal);
      }
      signal.addEventListener("abort", onAbort, { once: true });
      const turn = session.startTurn(turnId, turnController.signal);
      turn.push(text);
      turn.end();
      cancelTimeout = this.#scheduler.schedule(this.#audioTimeoutMs, () => {
        stop(
          new Error(`The TTS ${this.name} timed out: the audio of turn ${turnId} did not end in ${this.#audioTimeoutMs} ms.`),
        );
      });

      const chunks: Uint8Array[] = [];
      const iterator = turn.audio[Symbol.asyncIterator]();
      for (;;) {
        const next = await Promise.race([iterator.next(), stopped.then(() => null)]);
        if (failure !== null) {
          throw failure;
        }
        if (next === null || next.done === true) {
          break;
        }
        const chunk: TtsAudioChunk = next.value;
        if (chunk.type === "audio" && chunk.pcm24k !== undefined) {
          chunks.push(chunk.pcm24k);
        }
      }
      const samples = joinPcm16(chunks);
      if (samples.length === 0) {
        throw new Error(`The TTS ${this.name} gave no audio for turn ${turnId}.`);
      }
      return samples;
    } finally {
      cancelTimeout?.();
      signal.removeEventListener("abort", onAbort);
    }
  }

  async #discard(session: TtsSession): Promise<void> {
    if (this.#session === session) {
      this.#session = null;
    }
    await session.close();
  }
}
