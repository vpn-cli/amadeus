/**
 * Finds the echo delay of a call that has no confirmed echo, for example in the first reply.
 *
 * One test is no proof. An echo of a Bluetooth speaker gave a correlation of 0.38 to 0.68 in its first
 * 500 ms, and a caller over the agent agreed with the played audio by chance at one of the delays with
 * a value of up to 0.86. But the echo keeps its delay, and a chance match is gone after some tests.
 * Thus the finder follows each delay with a match, and FIND_STEPS clear tests confirm it. They must not
 * all have the same sound: one loud vowel stays in the window of 6 tests.
 *
 * It needs no speech start of the client VAD: the browser can let short and quiet parts of an echo
 * through, and the VAD gives no speech start for them.
 *
 * This module has no I/O, no clock and no timer. See docs/DESIGN.md, "Echo in the first reply".
 */
import type { SampleHistory } from "../audio/echo-reference.js";
import {
  ECHO_DELAY_TOLERANCE_MS,
  ECHO_FOLLOW_STEP_MS,
  ECHO_MAX_DELAY_MS,
  ECHO_MIN_CORRELATION,
  ECHO_MIN_EMPHASIS_CORRELATION,
  ECHO_MIN_SPEECH_DBFS,
  ECHO_REFERENCE_SAMPLES,
  ECHO_WINDOW_MS,
  ECHO_WINDOW_SAMPLES,
  classifySound,
  detectEcho,
  hasPlayedSound,
  levelDbfs,
  matchAtDelay,
  type DelayMatch,
  type EchoMatch,
} from "./echo-guard.js";

const STEP_FRAMES = ECHO_FOLLOW_STEP_MS / 20;

/** This number of clear tests at one delay confirms the echo. */
export const FIND_STEPS = 6;
/** With the delay of an earlier call, this number of clear tests in sequence confirms the echo. */
export const FIND_STEPS_WITH_HINT = 4;
/** After this number of tests, the window has no sound of the first test. */
const NEW_SOUND_STEPS = ECHO_WINDOW_MS / ECHO_FOLLOW_STEP_MS;
/** A delay with more tests than this with no match is a chance match. */
const MAX_MISSES = 2;
const MAX_CANDIDATES = 3;
/** Below this correlation, a followed delay has no match. */
const KEEP_CORRELATION = 0.4;
const HINT_HEAD_START = FIND_STEPS - FIND_STEPS_WITH_HINT;
/** A speech start waits a maximum of this number of tests (200 ms) for the result. */
export const MAX_WAIT_STEPS = 5;
/** A delay that kept its match in all these tests is an echo, if it has this number of clear tests. */
const MIN_CLEAR_STEPS = 2;
/** After this number of clear tests, a speech start does not end its wait at one test with no match. */
const SURE_STEPS = 3;
/** The part of a new clear match that moves the delay. */
const DELAY_SMOOTHING = 0.3;

interface Candidate {
  delayMs: number;
  /** The number of tests. */
  steps: number;
  /** The number of clear tests. The delay of an earlier call starts with HINT_HEAD_START. */
  hits: number;
  misses: number;
  /** The number of tests with no match since the last match, clear or weak. */
  lost: number;
}

const hasMatch = (match: DelayMatch, minCorrelation: number): boolean =>
  match.correlation >= minCorrelation &&
  match.emphasisCorrelation >= ECHO_MIN_EMPHASIS_CORRELATION;

/**
 * `echo`: the sound is an echo. With `isConfirmed`, the delay is the delay of the call.
 * `caller`: the sound of the open speech start is no echo.
 */
export type FinderResult =
  | { readonly kind: "echo"; readonly delayMs: number; readonly isConfirmed: boolean }
  | { readonly kind: "caller" };

export class EchoFinder {
  #hintMs: number | null;
  #hint: Candidate | null = null;
  #candidates: Candidate[] = [];
  #framesSinceTest = 0;
  #searchedLast = false;
  /** The possible echoes of a speech start with no result, and the number of tests since then. */
  #open: { candidates: Candidate[]; steps: number } | null = null;

  /** `hintMs` is the echo delay of an earlier call, or null. */
  constructor(hintMs: number | null = null) {
    this.#hintMs = hintMs;
    this.#resetHint();
  }

  /** The echo delay of an earlier call, or null. */
  get hintMs(): number | null {
    return this.#hintMs;
  }

  /** The audio output changed, so no known delay is true. An open speech start gets no result. */
  forget(): void {
    this.#open = null;
    this.#hintMs = null;
    this.#hint = null;
    this.#candidates = [];
  }

  /**
   * A speech start that `match` does not make an echo. True when it can still be an echo: then one of
   * the next calls of `push` gives the result, after a maximum of MAX_WAIT_STEPS tests.
   */
  openSpeechStart(match: EchoMatch, mic: SampleHistory, played: SampleHistory): boolean {
    const sound = mic.tail(ECHO_WINDOW_SAMPLES);
    const reference = played.tail(ECHO_REFERENCE_SAMPLES);
    this.#addCandidate(match, sound, reference);
    const candidates = this.#candidates.filter((c) => c.lost === 0);
    if (
      this.#hint !== null &&
      hasMatch(matchAtDelay(sound, reference, this.#hint.delayMs), KEEP_CORRELATION)
    ) {
      this.#hint.lost = 0;
      candidates.push(this.#hint);
    }
    this.#open = candidates.length > 0 ? { candidates, steps: 0 } : null;
    return this.#open !== null;
  }

  /** One mic frame of 20 ms came. */
  push(mic: SampleHistory, played: SampleHistory): FinderResult | null {
    this.#framesSinceTest = (this.#framesSinceTest + 1) % STEP_FRAMES;
    if (this.#framesSinceTest !== 0) {
      return null;
    }
    const sound = mic.tail(ECHO_WINDOW_SAMPLES);
    if (levelDbfs(sound) >= ECHO_MIN_SPEECH_DBFS && hasPlayedSound(played, 0, ECHO_MAX_DELAY_MS)) {
      const reference = played.tail(ECHO_REFERENCE_SAMPLES);
      const found = this.#test(sound, reference);
      if (found !== null) {
        this.#candidates = [];
        this.#open = null;
        this.#resetHint();
        return { kind: "echo", delayMs: found.delayMs, isConfirmed: true };
      }
      this.#search(sound, reference);
    }
    return this.#examineOpenStart();
  }

  #resetHint(): void {
    this.#hint =
      this.#hintMs === null
        ? null
        : {
            delayMs: this.#hintMs,
            steps: 0,
            hits: HINT_HEAD_START,
            misses: 0,
            lost: 1,
          };
  }

  /** Tests each known delay. Gives the delay that is now confirmed, or null. */
  #test(sound: Float32Array, reference: Float32Array): Candidate | null {
    for (const c of this.#hint === null ? this.#candidates : [this.#hint, ...this.#candidates]) {
      const match = matchAtDelay(sound, reference, c.delayMs);
      c.steps += 1;
      c.lost = hasMatch(match, KEEP_CORRELATION) ? 0 : c.lost + 1;
      if (classifySound(sound, match) === "echo") {
        c.hits += 1;
        c.delayMs += DELAY_SMOOTHING * (match.delayMs - c.delayMs);
        const isSure =
          c === this.#hint
            ? this.#isBestDelay(c, sound, reference)
            : c.steps >= NEW_SOUND_STEPS;
        if (c.hits >= FIND_STEPS && isSure) {
          return c;
        }
      } else if (c === this.#hint) {
        c.hits = HINT_HEAD_START;
        c.delayMs = this.#hintMs!;
      } else if (c.lost > 0) {
        c.misses += 1;
      }
    }
    this.#candidates = this.#candidates.filter((c) => c.misses <= MAX_MISSES);
    return null;
  }

  /**
   * The hint has less evidence, so it must also be the best of all delays. The vowels of an echo agree
   * with the played audio at more than one delay, and the hint can be the delay of a different speaker.
   */
  #isBestDelay(c: Candidate, sound: Float32Array, reference: Float32Array): boolean {
    return Math.abs(detectEcho(sound, reference).delayMs - c.delayMs) <= ECHO_DELAY_TOLERANCE_MS;
  }

  /** Examines all delays. This is the slow part, so it runs in each second test. */
  #search(sound: Float32Array, reference: Float32Array): void {
    this.#searchedLast = !this.#searchedLast && this.#candidates.length < MAX_CANDIDATES;
    if (this.#searchedLast) {
      this.#addCandidate(detectEcho(sound, reference), sound, reference);
    }
  }

  #addCandidate(match: EchoMatch, sound: Float32Array, reference: Float32Array): void {
    const isKnown = this.#candidates.some(
      (c) => Math.abs(c.delayMs - match.delayMs) <= ECHO_DELAY_TOLERANCE_MS,
    );
    if (isKnown || this.#candidates.length >= MAX_CANDIDATES) {
      return;
    }
    const near = matchAtDelay(sound, reference, match.delayMs);
    if (hasMatch(near, ECHO_MIN_CORRELATION)) {
      const hits = classifySound(sound, near) === "echo" ? 1 : 0;
      this.#candidates.push({ delayMs: match.delayMs, steps: 0, hits, misses: 0, lost: 0 });
    }
  }

  /**
   * The caller spoke if each possible echo of the speech start lost its match. One test with no match
   * is sufficient, but not for a delay that had more clear tests than a chance match has. A delay
   * that the finder does not follow any more is a chance match.
   */
  #examineOpenStart(): FinderResult | null {
    const open = this.#open;
    if (open === null) {
      return null;
    }
    open.steps += 1;
    open.candidates = open.candidates.filter(
      (c) =>
        c === this.#hint
          ? c.lost === 0
          : this.#candidates.includes(c) &&
            (c.lost === 0 || (c.lost === 1 && c.hits >= SURE_STEPS)),
    );
    if (open.candidates.length > 0 && open.steps < MAX_WAIT_STEPS) {
      return null;
    }
    this.#open = null;
    const echo = open.candidates.find(
      (c) =>
        c.lost === 0 && c.hits >= MIN_CLEAR_STEPS + (c === this.#hint ? HINT_HEAD_START : 0),
    );
    return echo === undefined
      ? { kind: "caller" }
      : { kind: "echo", delayMs: echo.delayMs, isConfirmed: false };
  }
}
