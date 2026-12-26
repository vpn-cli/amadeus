import { turnDetectorAbortError, turnDetectorError } from "../turn-detector/errors.js";
import type {
  AdapterError,
  AdapterScheduler,
  TurnDetectorAdapter,
  TurnDetectorCapabilities,
  TurnDetectorInput,
  TurnDetectorSession,
} from "../types.js";

/** One step of the script: the result of one score call. */
export interface ScriptedTurnScoreStep {
  /** The result of the call. Default: null (no score). */
  readonly score?: number | null;
  /** The wait in ms on the scheduler before the result. Default: 0. */
  readonly delayMs?: number;
  /**
   * If set, the call fails with this message, as an AdapterError with the
   * stage "vad" and the code "turn_detector_error".
   */
  readonly error?: string;
}

/** A number or null is the result of the call with no wait. */
export type ScriptedTurnScore = number | null | ScriptedTurnScoreStep;

export interface FakeTurnDetectorOptions {
  readonly scheduler: AdapterScheduler;
  /**
   * The results of the score calls, in sequence, for all sessions of the
   * adapter. Each score call takes the next step, also a call that fails or
   * aborts. After the last step, each call gives null.
   */
  readonly scores?: readonly ScriptedTurnScore[];
  /** The value of capabilities.audio. Default: false. */
  readonly audio?: boolean;
  /** The result of each open call, in sequence. An error fails the call. */
  readonly openErrors?: readonly (AdapterError | null)[];
}

/**
 * Scriptable fake TurnDetectorAdapter for keyless tests. It uses no model and
 * no network. Delays use the injected scheduler.
 */
export class FakeTurnDetectorAdapter implements TurnDetectorAdapter {
  readonly name = "fake-turn-detector";
  readonly capabilities: TurnDetectorCapabilities;
  readonly sessions: FakeTurnDetectorSession[] = [];
  readonly #scheduler: AdapterScheduler;
  readonly #scores: ScriptedTurnScore[];
  readonly #openErrors: Array<AdapterError | null>;

  constructor(options: FakeTurnDetectorOptions) {
    this.#scheduler = options.scheduler;
    this.#scores = [...(options.scores ?? [])];
    this.#openErrors = [...(options.openErrors ?? [])];
    this.capabilities = { audio: options.audio ?? false };
  }

  async open(): Promise<FakeTurnDetectorSession> {
    const nextErr = this.#openErrors.shift() ?? null;
    if (nextErr) {
      throw nextErr;
    }
    const session = new FakeTurnDetectorSession(this.#scheduler, this.#scores);
    this.sessions.push(session);
    return session;
  }
}

function toStep(scripted: ScriptedTurnScore | undefined): ScriptedTurnScoreStep {
  if (scripted === undefined || scripted === null) {
    return { score: null };
  }
  if (typeof scripted === "number") {
    return { score: scripted };
  }
  return scripted;
}

export class FakeTurnDetectorSession implements TurnDetectorSession {
  /** The turn id of each startTurn call. */
  readonly startedTurnIds: number[] = [];
  /** A copy of the frame of each push call. */
  readonly pushedFrames: Uint8Array[] = [];
  /** A copy of the input of each score call. */
  readonly scoreInputs: TurnDetectorInput[] = [];
  readonly #scheduler: AdapterScheduler;
  readonly #scores: ScriptedTurnScore[];
  #closeCount = 0;

  constructor(scheduler: AdapterScheduler, scores: ScriptedTurnScore[]) {
    this.#scheduler = scheduler;
    this.#scores = scores;
  }

  /** The number of close calls. */
  get closeCount(): number {
    return this.#closeCount;
  }

  get closed(): boolean {
    return this.#closeCount > 0;
  }

  startTurn(turnId: number): void {
    this.startedTurnIds.push(turnId);
  }

  push(pcm16Frame640B: Uint8Array): void {
    this.pushedFrames.push(pcm16Frame640B.slice());
  }

  score(input: TurnDetectorInput, signal: AbortSignal): Promise<number | null> {
    this.scoreInputs.push({ ...input });
    const step = toStep(this.#scores.shift());

    if (this.closed) {
      return Promise.reject(turnDetectorError("Fake turn detector session is closed"));
    }
    if (signal.aborted) {
      return Promise.reject(turnDetectorAbortError(signal));
    }

    const result = (): Promise<number | null> =>
      step.error !== undefined
        ? Promise.reject(turnDetectorError(step.error))
        : Promise.resolve(step.score ?? null);

    const delayMs = step.delayMs ?? 0;
    if (delayMs <= 0) {
      return result();
    }

    return new Promise<number | null>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) {
          return;
        }
        settled = true;
        cancel();
        reject(turnDetectorAbortError(signal));
      };
      const cancel = this.#scheduler.schedule(delayMs, () => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener("abort", onAbort);
        result().then(resolve, reject);
      });
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  async close(): Promise<void> {
    this.#closeCount += 1;
  }
}
