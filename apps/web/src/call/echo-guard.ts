/**
 * Echo guard of the client barge-in: is the sound in the microphone the agent's own voice?
 *
 * The test compares the last mic audio with the audio that the playback worklet played, for each
 * delay from 0 to ECHO_MAX_DELAY_MS. A Bluetooth speaker gave a delay of about 620 to 700 ms.
 * If the sound at a speech start is an echo, the controller does not stop the playback. It then
 * examines the sound again until the speech ends (EchoFollower), because the caller can start to
 * speak during the echo and the client VAD gives no second speech start then.
 *
 * This module has no I/O, no clock and no timer. See docs/DESIGN.md, "Echo guard".
 */
import { ECHO_SAMPLE_RATE } from "../audio/echo-reference.js";

const SAMPLES_PER_MS = ECHO_SAMPLE_RATE / 1000;

/** The length of the mic audio that one test compares. */
export const ECHO_WINDOW_MS = 240;
/** The longest echo delay that the test finds. */
export const ECHO_MAX_DELAY_MS = 1500;
/** An echo has at least this correlation with the played audio, if the call had a match at this delay before. */
export const ECHO_MIN_CORRELATION = 0.45;
/**
 * An echo at a delay that the call did not have before has at least this correlation. The vowels
 * of 2 different voices can agree by chance at one of the delays, but not 2 times at the same delay.
 */
export const ECHO_NEW_DELAY_CORRELATION = 0.6;
/** Two matches with a difference of this value or less have the same delay. */
export const ECHO_SAME_DELAY_MS = 80;
/**
 * An echo has at least this correlation at the same delay after the pre-emphasis filter. The pitch
 * of 2 voices can agree by chance, but then the higher frequencies do not agree.
 */
export const ECHO_MIN_EMPHASIS_CORRELATION = 0.2;
/** Below this correlation at the known delay, the sound is no longer only the echo. */
export const ECHO_LOST_CORRELATION = 0.35;
/** A sound below this level (dBFS) is not speech of the caller. */
export const ECHO_MIN_SPEECH_DBFS = -45;
/** The follower examines the known delay plus and minus this value. */
export const ECHO_DELAY_TOLERANCE_MS = 30;
/** The time between 2 tests of the follower. */
export const ECHO_FOLLOW_STEP_MS = 40;
/** This number of tests in sequence with no echo is speech of the caller. */
export const ECHO_LOST_STEPS = 4;

export const ECHO_WINDOW_SAMPLES = ECHO_WINDOW_MS * SAMPLES_PER_MS;
/** The number of reference samples of one test: the window at the longest delay. */
export const ECHO_REFERENCE_SAMPLES =
  (ECHO_WINDOW_MS + ECHO_MAX_DELAY_MS) * SAMPLES_PER_MS;

const PRE_EMPHASIS = 0.9;
/** Mean square below which the played audio is silence and cannot give an echo. */
const SILENCE_MEAN_SQUARE = 1e-7;

export interface EchoMatch {
  /** True when the sound in the microphone is the voice of the agent. */
  readonly isEcho: boolean;
  /** True when the sound agrees with the played audio. The caller of this function keeps the delay. */
  readonly isMatch: boolean;
  /** The highest correlation (0 to 1) of the mic with the played audio. */
  readonly correlation: number;
  /** The delay of this correlation. */
  readonly delayMs: number;
}

function preEmphasis(samples: Float32Array): Float32Array {
  const out = new Float32Array(samples.length);
  for (let i = 1; i < samples.length; i += 1) {
    out[i] = (samples[i] ?? 0) - PRE_EMPHASIS * (samples[i - 1] ?? 0);
  }
  return out;
}

function energy(samples: Float32Array): number {
  let sum = 0;
  for (const s of samples) {
    sum += s * s;
  }
  return sum;
}

/**
 * The highest correlation of `mic` with `reference`, for the lags from `fromLag` to `toLag`.
 * Both arrays end at the same time. A lag at which the reference is silent gives 0.
 */
function bestLag(
  mic: Float32Array,
  reference: Float32Array,
  fromLag: number,
  toLag: number,
): { readonly correlation: number; readonly lag: number } {
  const n = mic.length;
  const micEnergy = energy(mic);
  // energyBefore[i] is the energy of the reference samples before index i.
  const energyBefore = new Float64Array(reference.length + 1);
  for (let i = 0; i < reference.length; i += 1) {
    const r = reference[i] as number;
    energyBefore[i + 1] = (energyBefore[i] as number) + r * r;
  }
  let correlation = 0;
  let lag = 0;
  const lastLag = Math.min(toLag, reference.length - n);
  for (let candidate = Math.max(0, fromLag); candidate <= lastLag; candidate += 1) {
    const start = reference.length - n - candidate;
    const refEnergy = (energyBefore[start + n] as number) - (energyBefore[start] as number);
    if (refEnergy < n * SILENCE_MEAN_SQUARE) {
      continue;
    }
    let cross = 0;
    for (let i = 0; i < n; i += 1) {
      cross += (mic[i] as number) * (reference[start + i] as number);
    }
    const value = Math.abs(cross) / Math.sqrt(micEnergy * refEnergy + 1e-12);
    if (value > correlation) {
      correlation = value;
      lag = candidate;
    }
  }
  return { correlation, lag };
}

/**
 * The echo test at a speech start. `mic` holds the last ECHO_WINDOW_SAMPLES mic samples and
 * `reference` the last ECHO_REFERENCE_SAMPLES played samples, both at ECHO_SAMPLE_RATE.
 * `matchDelaysMs` holds the delay of each earlier match of the call.
 */
export function detectEcho(
  mic: Float32Array,
  reference: Float32Array,
  matchDelaysMs: readonly number[] = [],
): EchoMatch {
  const { correlation, lag } = bestLag(mic, reference, 0, reference.length);
  const delayMs = lag / SAMPLES_PER_MS;
  if (correlation < ECHO_MIN_CORRELATION) {
    return { isEcho: false, isMatch: false, correlation, delayMs };
  }
  const emphasis = bestLag(preEmphasis(mic), preEmphasis(reference), lag - 1, lag + 1);
  const isMatch = emphasis.correlation >= ECHO_MIN_EMPHASIS_CORRELATION;
  const isEcho =
    isMatch &&
    (correlation >= ECHO_NEW_DELAY_CORRELATION ||
      matchDelaysMs.some((known) => Math.abs(known - delayMs) <= ECHO_SAME_DELAY_MS));
  return { isEcho, isMatch, correlation, delayMs };
}

/**
 * Examines the sound after an echo at a speech start, one test for each ECHO_FOLLOW_STEP_MS.
 * `next` returns true when the caller speaks: a loud mic sound that does not agree with the
 * played audio at the known delay, in ECHO_LOST_STEPS tests in sequence.
 */
export class EchoFollower {
  readonly #fromLag: number;
  readonly #toLag: number;
  #lostSteps = 0;

  constructor(delayMs: number) {
    this.#fromLag = Math.floor((delayMs - ECHO_DELAY_TOLERANCE_MS) * SAMPLES_PER_MS);
    this.#toLag = Math.ceil((delayMs + ECHO_DELAY_TOLERANCE_MS) * SAMPLES_PER_MS);
  }

  next(mic: Float32Array, reference: Float32Array): boolean {
    const dbfs = 10 * Math.log10(energy(mic) / mic.length + 1e-12);
    const lost =
      dbfs >= ECHO_MIN_SPEECH_DBFS &&
      bestLag(mic, reference, this.#fromLag, this.#toLag).correlation <
        ECHO_LOST_CORRELATION;
    this.#lostSteps = lost ? this.#lostSteps + 1 : 0;
    return this.#lostSteps >= ECHO_LOST_STEPS;
  }
}
