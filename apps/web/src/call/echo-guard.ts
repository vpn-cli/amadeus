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
import { ECHO_SAMPLE_RATE, type SampleHistory } from "../audio/echo-reference.js";

const SAMPLES_PER_MS = ECHO_SAMPLE_RATE / 1000;

/** The length of the mic audio that one test compares. */
export const ECHO_WINDOW_MS = 240;
/** The longest echo delay that the test finds. */
export const ECHO_MAX_DELAY_MS = 1500;
/** An echo has at least this correlation with the played audio, if the last echo of the call had this delay. */
export const ECHO_MIN_CORRELATION = 0.45;
/**
 * An echo at a different delay has at least this correlation. The vowels of 2 different voices can
 * agree by chance at one of the delays.
 */
export const ECHO_NEW_DELAY_CORRELATION = 0.6;
/** Two echoes with a difference of this value or less have the same delay. */
export const ECHO_SAME_DELAY_MS = 80;
/**
 * An echo has at least this correlation at the same delay after the pre-emphasis filter. The pitch
 * of 2 voices can agree by chance, but then the higher frequencies do not agree.
 */
export const ECHO_MIN_EMPHASIS_CORRELATION = 0.2;
/**
 * Below these 2 correlations at the known delay, the sound is no longer only the echo. An echo has
 * short parts with a low correlation, but there the pre-emphasized audio still agrees. The voice of
 * the caller over an echo can have a correlation of 0.4, but its pre-emphasized audio does not agree.
 */
export const ECHO_LOST_CORRELATION = 0.5;
export const ECHO_LOST_EMPHASIS_CORRELATION = 0.2;
/** At or above these 2 correlations at the known delay, the sound is clearly the echo. */
export const ECHO_CLEAR_CORRELATION = 0.5;
export const ECHO_CLEAR_EMPHASIS_CORRELATION = 0.3;
/** A sound below this level (dBFS) is not speech of the caller. */
export const ECHO_MIN_SPEECH_DBFS = -45;
/**
 * The tests at the known delay examine it plus and minus this value. In a room, the best match of an
 * echo moves by up to 75 ms in one reply.
 */
export const ECHO_DELAY_TOLERANCE_MS = 80;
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
/** A block of the mic audio below this mean square (-60 dBFS) is a gap. */
const GAP_MEAN_SQUARE = 1e-6;
const GAP_BLOCK_SAMPLES = 20 * SAMPLES_PER_MS;
/** With less sound than this in the mic audio, a match by chance at one of the delays is likely. */
const SHORT_SOUND_SAMPLES = 120 * SAMPLES_PER_MS;
/** Then an echo at a new delay has at least this correlation. */
const ECHO_SHORT_SOUND_CORRELATION = 0.8;

export interface EchoMatch {
  /** True when the sound in the microphone is the voice of the agent. */
  readonly isEcho: boolean;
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

/** The parts [from, to) of the mic audio that are not silent, in samples. */
function openParts(mic: Float32Array): Array<readonly [number, number]> {
  const parts: Array<readonly [number, number]> = [];
  for (let from = 0; from < mic.length; from += GAP_BLOCK_SAMPLES) {
    const to = Math.min(mic.length, from + GAP_BLOCK_SAMPLES);
    const last = parts.at(-1);
    if (energy(mic.subarray(from, to)) < (to - from) * GAP_MEAN_SQUARE) {
      continue;
    }
    if (last !== undefined && last[1] === from) {
      parts[parts.length - 1] = [last[0], to];
    } else {
      parts.push([from, to]);
    }
  }
  return parts;
}

/**
 * The highest correlation of `mic` with `reference`, for the lags from `fromLag` to `toLag`.
 * Both arrays end at the same time. A lag at which the reference is silent gives 0.
 * The audio processing of the browser makes the mic silent for parts of an echo. These parts
 * do not count, because their played audio would make the correlation of the other parts low.
 */
function bestLag(
  mic: Float32Array,
  reference: Float32Array,
  fromLag: number,
  toLag: number,
): { readonly correlation: number; readonly lag: number } {
  const n = mic.length;
  // energyBefore[i] is the energy of the reference samples before index i.
  const energyBefore = new Float64Array(reference.length + 1);
  for (let i = 0; i < reference.length; i += 1) {
    const r = reference[i] as number;
    energyBefore[i + 1] = (energyBefore[i] as number) + r * r;
  }
  const open = openParts(mic);
  const micEnergy = open.reduce((sum, [from, to]) => sum + energy(mic.subarray(from, to)), 0);
  let correlation = 0;
  let lag = 0;
  const lastLag = Math.min(toLag, reference.length - n);
  for (let candidate = Math.max(0, fromLag); candidate <= lastLag; candidate += 1) {
    const start = reference.length - n - candidate;
    let refEnergy = 0;
    for (const [from, to] of open) {
      refEnergy += (energyBefore[start + to] as number) - (energyBefore[start + from] as number);
    }
    if (refEnergy < n * SILENCE_MEAN_SQUARE) {
      continue;
    }
    let cross = 0;
    for (const [from, to] of open) {
      for (let i = from; i < to; i += 1) {
        cross += (mic[i] as number) * (reference[start + i] as number);
      }
    }
    const value = Math.abs(cross) / Math.sqrt(micEnergy * refEnergy + 1e-12);
    if (value > correlation) {
      correlation = value;
      lag = candidate;
    }
  }
  return { correlation, lag };
}

/** The level of a sound in dBFS. */
export function levelDbfs(samples: Float32Array): number {
  return 10 * Math.log10(energy(samples) / samples.length + 1e-12);
}

/** The match of the mic with the played audio near a known delay. */
export interface DelayMatch {
  readonly correlation: number;
  readonly emphasisCorrelation: number;
  /** The delay of `correlation`. */
  readonly delayMs: number;
}

/** The test near the known delay. Both arrays end at the same time. */
export function matchAtDelay(
  mic: Float32Array,
  reference: Float32Array,
  delayMs: number,
): DelayMatch {
  const fromLag = Math.floor((delayMs - ECHO_DELAY_TOLERANCE_MS) * SAMPLES_PER_MS);
  const toLag = Math.ceil((delayMs + ECHO_DELAY_TOLERANCE_MS) * SAMPLES_PER_MS);
  const near = reference.subarray(Math.max(0, reference.length - mic.length - toLag));
  const { correlation, lag } = bestLag(mic, near, fromLag, toLag);
  const emphasis = bestLag(preEmphasis(mic), preEmphasis(near), fromLag, toLag);
  return { correlation, emphasisCorrelation: emphasis.correlation, delayMs: lag / SAMPLES_PER_MS };
}

/**
 * - `quiet`: no speech.
 * - `caller`: a loud sound that does not agree with the played audio.
 * - `echo`: a loud sound that clearly agrees with it.
 * - `unclear`: all other loud sounds, for example an echo with an error of the audio processing, or
 *   the caller and the echo together.
 */
export type SoundKind = "quiet" | "caller" | "echo" | "unclear";

export function classifySound(mic: Float32Array, match: DelayMatch): SoundKind {
  if (levelDbfs(mic) < ECHO_MIN_SPEECH_DBFS) {
    return "quiet";
  }
  if (
    match.correlation < ECHO_LOST_CORRELATION &&
    match.emphasisCorrelation < ECHO_LOST_EMPHASIS_CORRELATION
  ) {
    return "caller";
  }
  return match.correlation >= ECHO_CLEAR_CORRELATION &&
    match.emphasisCorrelation >= ECHO_CLEAR_EMPHASIS_CORRELATION
    ? "echo"
    : "unclear";
}

/** True when the agent played sound between `toMs` and `fromMs` ago. */
export function hasPlayedSound(played: SampleHistory, fromMs: number, toMs: number): boolean {
  const from = Math.max(0, Math.floor(fromMs)) * SAMPLES_PER_MS;
  const to = Math.min(ECHO_REFERENCE_SAMPLES, Math.ceil(toMs) * SAMPLES_PER_MS);
  const part = played.tail(to).subarray(0, to - from);
  return energy(part) > part.length * SILENCE_MEAN_SQUARE;
}

/**
 * The echo test at a speech start. `mic` holds the last ECHO_WINDOW_SAMPLES mic samples and
 * `reference` the last ECHO_REFERENCE_SAMPLES played samples, both at ECHO_SAMPLE_RATE.
 * `lastEchoDelayMs` is the delay of the last echo of the call, or null if the call had no echo.
 * A match that is not an echo does not count: chance matches of the caller would add up in a call.
 */
export function detectEcho(
  mic: Float32Array,
  reference: Float32Array,
  lastEchoDelayMs: number | null = null,
): EchoMatch {
  const { correlation, lag } = bestLag(mic, reference, 0, reference.length);
  const delayMs = lag / SAMPLES_PER_MS;
  if (correlation < ECHO_MIN_CORRELATION) {
    return { isEcho: false, correlation, delayMs };
  }
  const emphasis = bestLag(preEmphasis(mic), preEmphasis(reference), lag - 1, lag + 1);
  const isSameDelay =
    lastEchoDelayMs !== null && Math.abs(lastEchoDelayMs - delayMs) <= ECHO_SAME_DELAY_MS;
  const openSamples = openParts(mic).reduce((sum, [from, to]) => sum + to - from, 0);
  const minCorrelation =
    openSamples < SHORT_SOUND_SAMPLES ? ECHO_SHORT_SOUND_CORRELATION : ECHO_NEW_DELAY_CORRELATION;
  const isEcho =
    emphasis.correlation >= ECHO_MIN_EMPHASIS_CORRELATION &&
    (isSameDelay || correlation >= minCorrelation);
  return { isEcho, correlation, delayMs };
}

/**
 * Examines the sound after an echo at a speech start, one test for each ECHO_FOLLOW_STEP_MS.
 * `next` returns true when the caller speaks: a loud mic sound that does not agree with the
 * played audio at the known delay, in ECHO_LOST_STEPS tests in sequence.
 */
export class EchoFollower {
  readonly #delayMs: number;
  #lostSteps = 0;

  constructor(delayMs: number) {
    this.#delayMs = delayMs;
  }

  next(mic: Float32Array, reference: Float32Array): boolean {
    const kind = classifySound(mic, matchAtDelay(mic, reference, this.#delayMs));
    this.#lostSteps = kind === "caller" ? this.#lostSteps + 1 : 0;
    return this.#lostSteps >= ECHO_LOST_STEPS;
  }
}
