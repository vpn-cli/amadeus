/**
 * Pure noise functions for the speech evals: a seeded random source, white noise,
 * and a mix of speech and noise at a target signal-to-noise ratio (SNR).
 *
 * No function here reads a clock, calls `Math.random` or changes its input arrays.
 */

const UINT32_RANGE = 4294967296;
const MAX_UINT32 = UINT32_RANGE - 1;

/** The highest absolute sample value of a mix. A louder mix is scaled down to this peak. */
export const MIX_PEAK_LIMIT = 0.99;

/**
 * Returns a mulberry32 random source for an unsigned 32-bit integer seed.
 *
 * Each value is in [0, 1). The source uses integer operations and one exact division
 * by 2^32, so a seed gives the same sequence on every JavaScript engine.
 */
export function createSeededRandom(seed: number): () => number {
  if (!Number.isInteger(seed) || seed < 0 || seed > MAX_UINT32) {
    throw new RangeError(`Invalid seed: ${seed}. Use an integer from 0 to ${MAX_UINT32}.`);
  }
  let state = seed | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / UINT32_RANGE;
  };
}

/** Uniform white noise in [-1, 1): `2 * random() - 1` from `createSeededRandom(seed)`. */
export function generateWhiteNoise(length: number, seed: number): Float32Array {
  if (!Number.isInteger(length) || length < 0) {
    throw new RangeError(`Invalid length: ${length}. Use an integer of 0 or more.`);
  }
  const random = createSeededRandom(seed);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    out[i] = 2 * random() - 1;
  }
  return out;
}

/** The mean of the squared samples. 0 for an empty array. */
export function meanPower(samples: Float32Array): number {
  if (samples.length === 0) {
    return 0;
  }
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i] ?? 0;
    sum += x * x;
  }
  return sum / samples.length;
}

/**
 * The SNR in dB: `10 * log10(meanPower(signal) / meanPower(noise))`.
 * The arrays can have different lengths, because each power is a mean.
 */
export function measureSnrDb(signal: Float32Array, noise: Float32Array): number {
  return 10 * Math.log10(meanPower(signal) / meanPower(noise));
}

export interface MixAtSnrOptions {
  /** The first noise sample of the mix. Default 0. The noise repeats if it is shorter than the speech. */
  readonly noiseOffset?: number;
  /** The speech power for the SNR. Default: `meanPower(speech)`. */
  readonly signalPower?: number;
}

export interface MixAtSnrResult {
  /** `scale * (speech + noiseGain * noiseSegment)`. */
  readonly samples: Float32Array;
  /** The factor on the noise segment before the peak scale. */
  readonly noiseGain: number;
  /** 1, or `MIX_PEAK_LIMIT / peak` if the peak of the mix is more than `MIX_PEAK_LIMIT`. */
  readonly scale: number;
}

/**
 * Adds noise to speech at a target SNR in dB.
 *
 * 1. The noise segment has the length of `speech`. It starts at `noiseOffset` and repeats the noise if necessary.
 * 2. `noiseGain = sqrt(signalPower / (noisePower * 10^(targetSnrDb / 10)))`, with the power of the noise segment.
 * 3. If the peak of the mix is more than `MIX_PEAK_LIMIT`, all samples are multiplied by one factor.
 *    One factor on speech and noise keeps the SNR, and `float32ToInt16` then clamps no sample.
 *
 * Throws `RangeError` for a target that is not finite, empty noise, an offset outside the noise,
 * zero noise power or zero speech power.
 */
export function mixAtSnr(
  speech: Float32Array,
  noise: Float32Array,
  targetSnrDb: number,
  options: MixAtSnrOptions = {},
): MixAtSnrResult {
  if (!Number.isFinite(targetSnrDb)) {
    throw new RangeError(`Invalid target SNR: ${targetSnrDb} dB. Use a finite number.`);
  }
  if (noise.length === 0) {
    throw new RangeError("The noise is empty.");
  }
  const offset = options.noiseOffset ?? 0;
  if (!Number.isInteger(offset) || offset < 0 || offset >= noise.length) {
    throw new RangeError(`Invalid noise offset: ${offset}. Use an integer from 0 to ${noise.length - 1}.`);
  }
  const signalPower = options.signalPower ?? meanPower(speech);
  if (!Number.isFinite(signalPower) || signalPower <= 0) {
    throw new RangeError(`Invalid speech power: ${signalPower}. The speech power must be more than 0.`);
  }

  const segment = new Float32Array(speech.length);
  for (let i = 0; i < speech.length; i++) {
    segment[i] = noise[(offset + i) % noise.length] ?? 0;
  }
  const noisePower = meanPower(segment);
  if (noisePower <= 0) {
    throw new RangeError("The noise segment has zero power.");
  }

  const noiseGain = Math.sqrt(signalPower / (noisePower * 10 ** (targetSnrDb / 10)));
  const mixed = new Float64Array(speech.length);
  let peak = 0;
  for (let i = 0; i < speech.length; i++) {
    const value = (speech[i] ?? 0) + noiseGain * (segment[i] ?? 0);
    mixed[i] = value;
    peak = Math.max(peak, Math.abs(value));
  }

  const scale = peak > MIX_PEAK_LIMIT ? MIX_PEAK_LIMIT / peak : 1;
  const samples = new Float32Array(speech.length);
  for (let i = 0; i < speech.length; i++) {
    samples[i] = (mixed[i] ?? 0) * scale;
  }
  return { samples, noiseGain, scale };
}
