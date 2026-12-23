import { describe, expect, it } from "vitest";
import {
  createSeededRandom,
  generateWhiteNoise,
  meanPower,
  measureSnrDb,
  MIX_PEAK_LIMIT,
  mixAtSnr,
} from "./noise.js";

function sine(length: number, amplitude: number, hz: number, sampleRate = 16000): Float32Array {
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    out[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / sampleRate);
  }
  return out;
}

/** The SNR of `scale * speech` against the rest of the mix. */
function measuredMixSnrDb(speech: Float32Array, mixed: Float32Array, scale: number): number {
  const signal = new Float32Array(speech.length);
  const residual = new Float32Array(speech.length);
  for (let i = 0; i < speech.length; i++) {
    signal[i] = scale * (speech[i] ?? 0);
    residual[i] = (mixed[i] ?? 0) - scale * (speech[i] ?? 0);
  }
  return measureSnrDb(signal, residual);
}

function peakOf(samples: Float32Array): number {
  let peak = 0;
  for (const x of samples) {
    peak = Math.max(peak, Math.abs(x));
  }
  return peak;
}

describe("createSeededRandom", () => {
  it("gives the mulberry32 values for seed 1", () => {
    const random = createSeededRandom(1);
    expect([random(), random(), random()]).toEqual([0.6270739405881613, 0.002735721180215478, 0.5274470399599522]);
  });

  it("gives the same sequence for the same seed and a different sequence for another seed", () => {
    const a = createSeededRandom(42);
    const b = createSeededRandom(42);
    const first = Array.from({ length: 1000 }, () => a());
    const second = Array.from({ length: 1000 }, () => b());
    expect(second).toEqual(first);

    const one = createSeededRandom(1);
    const two = createSeededRandom(2);
    const fromOne = Array.from({ length: 10 }, () => one());
    const fromTwo = Array.from({ length: 10 }, () => two());
    expect(fromTwo).not.toEqual(fromOne);
  });

  it("gives values in [0, 1)", () => {
    const random = createSeededRandom(123456789);
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < 10000; i++) {
      const value = random();
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
    expect(min).toBeGreaterThanOrEqual(0);
    expect(max).toBeLessThan(1);
  });

  it("accepts the limits of the seed range", () => {
    expect(() => createSeededRandom(0)).not.toThrow();
    expect(() => createSeededRandom(2 ** 32 - 1)).not.toThrow();
  });

  it.each([-1, 1.5, 2 ** 32, Number.NaN])("throws RangeError for seed %s", (seed) => {
    expect(() => createSeededRandom(seed)).toThrow(RangeError);
  });
});

describe("generateWhiteNoise", () => {
  it("gives 2 * v - 1 for the values of the seeded source", () => {
    const noise = generateWhiteNoise(3, 1);
    expect(Array.from(noise)).toEqual([
      Math.fround(2 * 0.6270739405881613 - 1),
      Math.fround(2 * 0.002735721180215478 - 1),
      Math.fround(2 * 0.5274470399599522 - 1),
    ]);
  });

  it("gives an empty array for length 0", () => {
    expect(generateWhiteNoise(0, 1)).toEqual(new Float32Array(0));
  });

  it("has a mean near 0 and the power of uniform noise (1/3)", () => {
    const noise = generateWhiteNoise(48000, 20261222);
    let sum = 0;
    for (const x of noise) {
      sum += x;
    }
    expect(Math.abs(sum / noise.length)).toBeLessThan(0.02);
    expect(meanPower(noise)).toBeGreaterThan(1 / 3 - 0.01);
    expect(meanPower(noise)).toBeLessThan(1 / 3 + 0.01);
  });

  it("throws RangeError for a length that is not a whole number of 0 or more", () => {
    expect(() => generateWhiteNoise(-1, 1)).toThrow(RangeError);
    expect(() => generateWhiteNoise(2.5, 1)).toThrow(RangeError);
  });
});

describe("meanPower and measureSnrDb", () => {
  it("gives 0 for an empty array and the mean of squares for other arrays", () => {
    expect(meanPower(new Float32Array(0))).toBe(0);
    expect(meanPower(new Float32Array([0.5, -0.5, 0.5, -0.5]))).toBe(0.25);
  });

  it("gives 20 dB for a signal with 10 times the amplitude of the noise", () => {
    const signal = new Float32Array([0.5, -0.5]);
    const noise = new Float32Array([0.05, -0.05, 0.05]);
    expect(measureSnrDb(signal, noise)).toBeCloseTo(20, 6);
  });
});

describe("mixAtSnr", () => {
  const speech = sine(16000, 0.3, 440);
  const noise = generateWhiteNoise(16000, 7);

  it.each([20, 10, 5, 0, -5])("hits the target SNR of %s dB", (target) => {
    const result = mixAtSnr(speech, noise, target);
    expect(result.samples.length).toBe(speech.length);
    expect(Math.abs(measuredMixSnrDb(speech, result.samples, result.scale) - target)).toBeLessThanOrEqual(0.01);
  });

  it("repeats a short noise from the offset", () => {
    const shortSpeech = sine(250, 0.2, 440);
    const shortNoise = generateWhiteNoise(100, 3);
    const result = mixAtSnr(shortSpeech, shortNoise, 10, { noiseOffset: 30 });
    expect(result.scale).toBe(1);
    for (let i = 0; i < shortSpeech.length; i++) {
      const recovered = ((result.samples[i] ?? 0) - (shortSpeech[i] ?? 0)) / result.noiseGain;
      expect(Math.abs(recovered - (shortNoise[(30 + i) % 100] ?? 0))).toBeLessThanOrEqual(1e-6);
    }
  });

  it("scales a loud mix down to the peak limit and keeps the SNR", () => {
    const loud = sine(16000, 0.95, 440);
    const result = mixAtSnr(loud, noise, -5);
    expect(result.scale).toBeLessThan(1);
    // Float32 storage rounds 0.99 to Math.fround(0.99), the nearest Float32 value.
    expect(peakOf(result.samples)).toBeLessThanOrEqual(Math.fround(MIX_PEAK_LIMIT));
    expect(Math.abs(measuredMixSnrDb(loud, result.samples, result.scale) - -5)).toBeLessThanOrEqual(0.01);
  });

  it("uses the signalPower option in the noise gain", () => {
    const signalPower = 0.02;
    const target = 10;
    const result = mixAtSnr(speech, noise, target, { signalPower });
    const expectedGain = Math.sqrt(signalPower / (meanPower(noise) * 10 ** (target / 10)));
    expect(Math.abs(result.noiseGain - expectedGain)).toBeLessThanOrEqual(1e-9);
  });

  it("does not change its inputs and gives equal arrays for equal inputs", () => {
    const speechCopy = speech.slice();
    const noiseCopy = noise.slice();
    const first = mixAtSnr(speech, noise, 5, { noiseOffset: 11 });
    const second = mixAtSnr(speech, noise, 5, { noiseOffset: 11 });
    expect(speech).toEqual(speechCopy);
    expect(noise).toEqual(noiseCopy);
    expect(second.samples).toEqual(first.samples);
    expect(second.noiseGain).toBe(first.noiseGain);
    expect(second.scale).toBe(first.scale);
  });

  it.each([
    ["a NaN target", () => mixAtSnr(speech, noise, Number.NaN)],
    ["an infinite target", () => mixAtSnr(speech, noise, Number.POSITIVE_INFINITY)],
    ["empty noise", () => mixAtSnr(speech, new Float32Array(0), 10)],
    ["all-zero noise", () => mixAtSnr(speech, new Float32Array(100), 10)],
    ["all-zero speech", () => mixAtSnr(new Float32Array(100), noise, 10)],
    ["offset -1", () => mixAtSnr(speech, noise, 10, { noiseOffset: -1 })],
    ["an offset equal to the noise length", () => mixAtSnr(speech, noise, 10, { noiseOffset: noise.length })],
  ])("throws RangeError for %s", (_name, call) => {
    expect(call).toThrow(RangeError);
  });
});
