import type {
  AdapterScheduler,
  SttEvent,
  TurnDetectorSession,
} from "../adapters/types.js";
import type { TurnTimer } from "../metrics/turn-timer.js";
import type { TurnScoreSource } from "../vad/policy-segmenter.js";
import type { Clock } from "./clock.js";

/** The first failure of the detector. The runtime reports it as one error (stage vad, code turn_detector_error). */
export interface TurnDetectorErrorReport {
  /** The id of the active turn at the failure, or null if no turn is active. */
  readonly turnId: number | null;
  readonly message: string;
}

export interface TurnDetectorControllerOptions {
  readonly session: TurnDetectorSession;
  /** capabilities.audio of the adapter. If false, the controller pushes no frame. */
  readonly audio: boolean;
  /** The time limit of one score call, in ms. At the limit, the call aborts and the policy uses no score. */
  readonly scoreTimeoutMs: number;
  readonly clock: Clock;
  readonly scheduler: AdapterScheduler;
  readonly turnTimer: TurnTimer;
  /** Called a maximum of 1 time in the life of the controller, at the first failure. */
  readonly onError: (report: TurnDetectorErrorReport) => void;
}

interface OpenScoreCall {
  readonly turnId: number;
  readonly startedAt: number;
  readonly abort: AbortController;
  cancelTimeout: () => void;
}

function isValidScore(value: unknown): value is number | null {
  return (
    value === null ||
    (typeof value === "number" &&
      Number.isFinite(value) &&
      value >= 0 &&
      value <= 1)
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Owns the turn detector session of one call (the turn detector stage).
 *
 * - It keeps the newest score of the active turn. The segmenter reads it with currentScore().
 * - It has a maximum of 1 open score call. The frame path never waits for a score call.
 * - Speech, the end of the turn, an abort of the turn, the close and the time limit abort the open call.
 *   The result of an aborted call is not used and is not an error.
 * - The first failure gives 1 error report. After it, the controller makes no more detector calls.
 */
export class TurnDetectorController implements TurnScoreSource {
  readonly #session: TurnDetectorSession;
  readonly #audio: boolean;
  readonly #scoreTimeoutMs: number;
  readonly #clock: Clock;
  readonly #scheduler: AdapterScheduler;
  readonly #turnTimer: TurnTimer;
  readonly #onError: (report: TurnDetectorErrorReport) => void;

  #activeTurnId: number | null = null;
  #lastStartedTurnId: number | null = null;
  #finals: string[] = [];
  #partial = "";
  #score: number | null = null;
  #call: OpenScoreCall | null = null;
  #failed = false;
  #closed = false;
  #closePromise: Promise<void> | null = null;

  constructor(options: TurnDetectorControllerOptions) {
    this.#session = options.session;
    this.#audio = options.audio;
    this.#scoreTimeoutMs = options.scoreTimeoutMs;
    this.#clock = options.clock;
    this.#scheduler = options.scheduler;
    this.#turnTimer = options.turnTimer;
    this.#onError = options.onError;
  }

  /** 0 or 1. */
  get openScoreCalls(): number {
    return this.#call === null ? 0 : 1;
  }

  get failed(): boolean {
    return this.#failed;
  }

  /** The finals of the turn in sequence, then the newest partial, joined with one space. */
  get transcript(): string {
    return [...this.#finals, this.#partial]
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
      .join(" ");
  }

  /** Starts the audio of a turn. The session clears the audio that it has. */
  startTurn(turnId: number, prerollFrames: readonly Uint8Array[]): void {
    this.#startSpeech(turnId, prerollFrames, true);
  }

  /**
   * A second speech start of the turn, after a pause. The session keeps the audio of the turn, so
   * `newFrames` has only the frames that the session does not have.
   */
  resumeTurn(turnId: number, newFrames: readonly Uint8Array[]): void {
    this.#startSpeech(turnId, newFrames, false);
  }

  #startSpeech(turnId: number, frames: readonly Uint8Array[], isNewAudio: boolean): void {
    if (this.#closed || this.#failed) {
      return;
    }
    this.#abortCall();
    if (turnId !== this.#lastStartedTurnId) {
      this.#finals = [];
      this.#partial = "";
      this.#lastStartedTurnId = turnId;
    }
    this.#activeTurnId = turnId;
    try {
      if (isNewAudio) {
        this.#session.startTurn(turnId);
      }
      if (this.#audio) {
        for (const frame of frames) {
          if (this.#failed) {
            return;
          }
          this.#session.push?.(frame);
        }
      }
    } catch (error) {
      this.#fail(error);
    }
  }

  /** Gives the frame to the session. The result is false if the session did not get it, for example between 2 speech parts. */
  pushFrame(frame: Uint8Array): boolean {
    if (!this.#audio || !this.#canCall()) {
      return false;
    }
    try {
      this.#session.push?.(frame);
      return true;
    } catch (error) {
      this.#fail(error);
      return false;
    }
  }

  onSttEvent(event: SttEvent): void {
    if (event.type === "error" || event.turnId !== this.#lastStartedTurnId) {
      return;
    }
    if (event.type === "final") {
      this.#finals.push(event.text);
      this.#partial = "";
    } else {
      this.#partial = event.text;
    }
  }

  abortTurn(turnId: number): void {
    if (this.#activeTurnId === null || turnId !== this.#activeTurnId) {
      return;
    }
    this.#abortCall();
    this.#activeTurnId = null;
  }

  currentScore(): number | null {
    if (!this.#canCall()) {
      return null;
    }
    return this.#score;
  }

  onSilentWindow(silenceMs: number): void {
    const turnId = this.#activeTurnId;
    if (turnId === null || !this.#canCall() || this.#call !== null) {
      return;
    }
    const call: OpenScoreCall = {
      turnId,
      startedAt: this.#clock.now(),
      abort: new AbortController(),
      cancelTimeout: () => {},
    };
    this.#call = call;
    call.cancelTimeout = this.#scheduler.schedule(this.#scoreTimeoutMs, () => {
      if (this.#call === call) {
        this.#abortCall();
      }
    });

    let pending: Promise<number | null>;
    try {
      pending = this.#session.score(
        { turnId, transcript: this.transcript, silenceMs },
        call.abort.signal,
      );
    } catch (error) {
      this.#fail(error);
      return;
    }
    void Promise.resolve(pending).then(
      (result) => this.#onResult(call, result),
      (error: unknown) => this.#onRejection(call, error),
    );
  }

  onVoicedWindow(): void {
    if (this.#activeTurnId === null) {
      return;
    }
    this.#abortCall();
  }

  onSpeechEnd(): void {
    this.#abortCall();
    this.#activeTurnId = null;
  }

  close(): Promise<void> {
    if (this.#closePromise !== null) {
      return this.#closePromise;
    }
    this.#abortCall();
    this.#activeTurnId = null;
    this.#closed = true;
    this.#closePromise = this.#closeSession();
    return this.#closePromise;
  }

  async #closeSession(): Promise<void> {
    try {
      await this.#session.close();
    } catch (error) {
      this.#fail(error);
    }
  }

  #canCall(): boolean {
    return !this.#closed && !this.#failed && this.#activeTurnId !== null;
  }

  /** Aborts the open call (if any), cancels its time limit and clears the stored score. */
  #abortCall(): void {
    const call = this.#call;
    this.#call = null;
    this.#score = null;
    if (call !== null) {
      call.cancelTimeout();
      call.abort.abort();
    }
  }

  #onResult(call: OpenScoreCall, result: unknown): void {
    if (call.abort.signal.aborted || this.#call !== call) {
      return;
    }
    this.#call = null;
    call.cancelTimeout();
    if (!isValidScore(result)) {
      this.#fail(
        new Error(`Turn detector score is not valid: ${String(result)}`),
      );
      return;
    }
    this.#score = result;
    const now = this.#clock.now();
    this.#turnTimer.recordTurnDetectorScore(
      call.turnId,
      now,
      now - call.startedAt,
      result,
    );
  }

  #onRejection(call: OpenScoreCall, error: unknown): void {
    if (call.abort.signal.aborted) {
      return;
    }
    if (this.#call === call) {
      this.#call = null;
      call.cancelTimeout();
    }
    this.#fail(error);
  }

  #fail(error: unknown): void {
    if (this.#failed) {
      return;
    }
    this.#failed = true;
    this.#abortCall();
    try {
      this.#onError({ turnId: this.#activeTurnId, message: errorMessage(error) });
    } catch {
      // The report callback must not break the frame path or the close.
    }
  }
}
