/**
 * Echo mask of the client: silence in place of a mic frame that is only the echo of the agent.
 *
 * The mask is off until the call has a confirmed echo: a delay at which the mic agreed with the
 * played audio in CONFIRM_STEPS tests. A call with no echo thus sends each frame unchanged and at
 * once.
 *
 * With a confirmed echo, the mask works only while an echo can arrive (the echo time): the agent
 * played sound one echo delay ago. In this time, each frame waits HOLD_FRAMES frames. The test needs
 * this time to find the voice of the caller, and the first sounds of the caller must not be lost.
 * After the echo time, all frames that wait go out at once, so the delay is 0 again.
 *
 * This module has no I/O, no clock and no timer. See docs/DESIGN.md, "Echo mask".
 */
import type { SampleHistory } from "../audio/echo-reference.js";
import {
  ECHO_DELAY_TOLERANCE_MS,
  ECHO_FOLLOW_STEP_MS,
  ECHO_MIN_SPEECH_DBFS,
  ECHO_REFERENCE_SAMPLES,
  ECHO_WINDOW_MS,
  ECHO_WINDOW_SAMPLES,
  classifySound,
  hasPlayedSound,
  levelDbfs,
  matchAtDelay,
  type DelayMatch,
  type SoundKind,
} from "./echo-guard.js";

const FRAME_MS = 20;
const STEP_FRAMES = ECHO_FOLLOW_STEP_MS / FRAME_MS;

/** The number of frames that wait in the echo time. */
export const HOLD_FRAMES = 14;
/** This number of tests with a clear echo at one delay confirms the echo of the call. */
export const CONFIRM_STEPS = 4;
/** This number of tests in sequence with no echo is the voice of the caller. */
export const CALLER_STEPS = 2;
/** This number of tests in sequence with a clear echo ends the voice of the caller. */
export const ECHO_STEPS = 3;
/** This number of quiet tests in sequence ends the voice of the caller. */
const QUIET_STEPS = 6;
/** The room keeps the sound of the speaker for this time. */
const ECHO_TAIL_MS = 200;
/** The part of a new clear match that moves the known delay. */
const DELAY_SMOOTHING = 0.1;

/** The frames that a clear echo covers at the last of its ECHO_STEPS tests. */
const ECHO_BACK_FRAMES =
  ((ECHO_STEPS - 1) * ECHO_FOLLOW_STEP_MS + ECHO_WINDOW_MS / 2) / FRAME_MS;

export interface MaskedFrame<T> {
  readonly frame: T;
  /** True when the frame is only the echo of the agent: send silence in its place. */
  readonly masked: boolean;
}

interface WaitingFrame<T> {
  readonly frame: T;
  isCaller: boolean;
}

function testSound(
  delayMs: number,
  mic: SampleHistory,
  played: SampleHistory,
): { readonly kind: SoundKind; readonly match: DelayMatch } {
  const sound = mic.tail(ECHO_WINDOW_SAMPLES);
  const match = matchAtDelay(sound, played.tail(ECHO_REFERENCE_SAMPLES), delayMs);
  return { kind: classifySound(sound, match), match };
}

export class EchoMask<T> {
  #delayMs: number | null = null;
  /** An echo of a speech start that has no confirmation yet. */
  #candidate: { delayMs: number; steps: number } | null = null;
  #waiting: WaitingFrame<T>[] = [];
  #isEchoTime = false;
  #isCaller = false;
  #callerSteps = 0;
  #echoSteps = 0;
  #quietSteps = 0;
  #framesSinceTest = 0;

  /** The delay of the confirmed echo of the call, or null. */
  get delayMs(): number | null {
    return this.#delayMs;
  }

  /** True when the caller speaks now, in the time in which an echo can arrive. */
  get hasCallerNow(): boolean {
    return this.#isEchoTime && this.#isCaller;
  }

  /** A speech start was an echo with this delay. The next tests confirm it. */
  observeEcho(delayMs: number): void {
    const isNear = (known: number | undefined | null) =>
      known !== undefined && known !== null && Math.abs(delayMs - known) <= ECHO_DELAY_TOLERANCE_MS;
    if (!isNear(this.#delayMs) && !isNear(this.#candidate?.delayMs)) {
      this.#candidate = { delayMs, steps: 0 };
    }
  }

  /**
   * One mic frame. The last samples of `mic` are the samples of this frame. Gives the frames to
   * send now, in their sequence.
   */
  push(frame: T, mic: SampleHistory, played: SampleHistory): MaskedFrame<T>[] {
    this.#framesSinceTest = (this.#framesSinceTest + 1) % STEP_FRAMES;
    const isTestFrame = this.#framesSinceTest === 0;
    if (isTestFrame && this.#candidate !== null) {
      this.#testCandidate(this.#candidate, mic, played);
    }
    const delayMs = this.#delayMs;
    if (delayMs === null) {
      return [{ frame, masked: false }];
    }
    const isEchoTime = hasPlayedSound(
      played,
      delayMs - ECHO_DELAY_TOLERANCE_MS,
      delayMs + ECHO_DELAY_TOLERANCE_MS + ECHO_TAIL_MS,
    );
    if (!isEchoTime) {
      this.#isEchoTime = false;
      return [...this.#flush(), { frame, masked: false }];
    }
    if (!this.#isEchoTime) {
      this.#isEchoTime = true;
      // No echo could arrive before now, so a loud sound is the caller.
      const isLoud = levelDbfs(mic.tail(ECHO_WINDOW_SAMPLES)) >= ECHO_MIN_SPEECH_DBFS;
      this.#setCaller(isLoud);
    }
    this.#waiting.push({ frame, isCaller: this.#isCaller });
    if (isTestFrame) {
      this.#test(delayMs, mic, played);
    }
    return this.#waiting.length > HOLD_FRAMES ? [this.#release(this.#waiting.shift()!)] : [];
  }

  #release(waiting: WaitingFrame<T>): MaskedFrame<T> {
    return { frame: waiting.frame, masked: !waiting.isCaller };
  }

  #flush(): MaskedFrame<T>[] {
    return this.#waiting.splice(0).map((waiting) => this.#release(waiting));
  }

  #setCaller(isCaller: boolean): void {
    this.#isCaller = isCaller;
    this.#callerSteps = 0;
    this.#echoSteps = 0;
    this.#quietSteps = 0;
  }

  #testCandidate(
    candidate: { delayMs: number; steps: number },
    mic: SampleHistory,
    played: SampleHistory,
  ): void {
    const { kind, match } = testSound(candidate.delayMs, mic, played);
    if (kind === "caller") {
      this.#candidate = null;
    } else if (kind === "echo") {
      candidate.steps += 1;
      if (candidate.steps >= CONFIRM_STEPS) {
        this.#delayMs = match.delayMs;
        this.#candidate = null;
      }
    }
  }

  #test(delayMs: number, mic: SampleHistory, played: SampleHistory): void {
    const { kind, match } = testSound(delayMs, mic, played);
    this.#callerSteps = kind === "caller" ? this.#callerSteps + 1 : 0;
    this.#echoSteps = kind === "echo" ? this.#echoSteps + 1 : 0;
    this.#quietSteps = kind === "quiet" ? this.#quietSteps + 1 : 0;
    if (kind === "echo") {
      this.#delayMs = delayMs + DELAY_SMOOTHING * (match.delayMs - delayMs);
    }
    if (!this.#isCaller && this.#callerSteps >= CALLER_STEPS) {
      this.#setCaller(true);
      for (const waiting of this.#waiting) {
        waiting.isCaller = true;
      }
    } else if (this.#isCaller && this.#echoSteps >= ECHO_STEPS) {
      this.#setCaller(false);
      for (const waiting of this.#waiting.slice(-ECHO_BACK_FRAMES)) {
        waiting.isCaller = false;
      }
    } else if (this.#isCaller && this.#quietSteps >= QUIET_STEPS) {
      this.#setCaller(false);
    }
  }
}
