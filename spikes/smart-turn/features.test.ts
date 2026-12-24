// Locked test of subtask S2 (run 20261224-1855-smturn). The verifier wrote it before the code existed.
// It reads only committed files: reference/features-reference.json (made by reference/make-reference.py
// with the numpy reference code) and the WAV fixtures of the repo. No Python, no network, no model file.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  fitToEightSeconds,
  pcm16ToFloat32,
  SMART_TURN_FRAMES,
  SMART_TURN_MAX_SAMPLES,
  SMART_TURN_MEL_BINS,
  SMART_TURN_SAMPLE_RATE,
  smartTurnFeatures,
} from "./features.js";
import { parsePcm16Wav } from "./wav.js";

const SPIKE_DIR = path.dirname(fileURLToPath(import.meta.url));
/** The repo root: the WAV paths of the reference file start there (../../fixtures/audio/). */
const REPO_ROOT = path.resolve(SPIKE_DIR, "../..");

interface ReferenceCase {
  readonly id: string;
  readonly wav: string | null;
  readonly startSample: number;
  readonly endSample: number;
  readonly sum: number;
  readonly min: number;
  readonly max: number;
  readonly values: readonly number[];
}

interface ReferenceFile {
  readonly version: number;
  readonly frameStep: number;
  readonly cases: readonly ReferenceCase[];
}

const REFERENCE = JSON.parse(readFileSync(path.join(SPIKE_DIR, "reference/features-reference.json"), "utf8")) as ReferenceFile;

const VALUE_TOLERANCE = 1e-4;
const SUM_TOLERANCE = 0.01;

function samplesOf(item: ReferenceCase): Int16Array {
  if (item.wav === null) {
    return new Int16Array(item.endSample - item.startSample);
  }
  const wav = parsePcm16Wav(new Uint8Array(readFileSync(path.join(REPO_ROOT, item.wav))));
  return wav.samples.slice(item.startSample, item.endSample);
}

describe("fitToEightSeconds", () => {
  it("puts zeros at the start of a short input", () => {
    const fitted = fitToEightSeconds(Float32Array.from([0.25, -0.5, 0.75]));

    expect(fitted).toHaveLength(SMART_TURN_MAX_SAMPLES);
    expect(fitted.subarray(0, SMART_TURN_MAX_SAMPLES - 3).every((value) => value === 0)).toBe(true);
    expect([...fitted.subarray(SMART_TURN_MAX_SAMPLES - 3)]).toEqual([0.25, -0.5, 0.75]);
    expect(fitToEightSeconds(new Float32Array(0)).every((value) => value === 0)).toBe(true);
  });

  it("keeps the last 128000 samples of a long input", () => {
    const long = Float32Array.from({ length: 130_000 }, (_, i) => i);
    const fitted = fitToEightSeconds(long);

    expect(SMART_TURN_MAX_SAMPLES).toBe(128_000);
    expect(fitted).toHaveLength(128_000);
    expect(fitted[0]).toBe(2000);
    expect(fitted[127_999]).toBe(129_999);
    const exact = Float32Array.from({ length: 128_000 }, (_, i) => (i % 7) / 7);
    expect([...fitToEightSeconds(exact)]).toEqual([...exact]);
  });
});

describe("smartTurnFeatures", () => {
  it("gives -1.5 for each value of a silent input", () => {
    const features = smartTurnFeatures(new Float32Array(SMART_TURN_SAMPLE_RATE));

    expect(features).toHaveLength(SMART_TURN_MEL_BINS * SMART_TURN_FRAMES);
    expect(features.every((value) => Math.abs(value + 1.5) <= 1e-6)).toBe(true);
  });

  it("gives 64000 finite values", () => {
    expect([SMART_TURN_SAMPLE_RATE, SMART_TURN_MAX_SAMPLES, SMART_TURN_MEL_BINS, SMART_TURN_FRAMES]).toEqual([16000, 128000, 80, 800]);
    for (const seconds of [1, 10]) {
      const tone = Float32Array.from(
        { length: seconds * SMART_TURN_SAMPLE_RATE },
        (_, i) => 0.3 * Math.sin((2 * Math.PI * 440 * i) / SMART_TURN_SAMPLE_RATE) + 0.05 * Math.sin(i * 0.37),
      );
      const features = smartTurnFeatures(tone);

      expect(features).toHaveLength(64_000);
      expect(features.every((value) => Number.isFinite(value))).toBe(true);
    }
  });

  it("changes pcm16 to float32 with a division by 32768", () => {
    expect([...pcm16ToFloat32(Int16Array.from([-32768, -16384, 0, 16384, 32767]))]).toEqual([-1, -0.5, 0, 0.5, 32767 / 32768]);
  });

  it("is equal to the reference file within 1e-4", () => {
    expect(REFERENCE.version).toBe(1);
    expect(REFERENCE.cases.map((item) => item.id)).toEqual(["mid-pause-pause", "speech-normal-10s", "silence-1s"]);
    const frames = Array.from({ length: Math.ceil(SMART_TURN_FRAMES / REFERENCE.frameStep) }, (_, k) => k * REFERENCE.frameStep);

    for (const item of REFERENCE.cases) {
      const features = smartTurnFeatures(pcm16ToFloat32(samplesOf(item)));
      expect(features).toHaveLength(64_000);
      expect(item.values).toHaveLength(SMART_TURN_MEL_BINS * frames.length);

      let maxDifference = 0;
      let k = 0;
      for (let mel = 0; mel < SMART_TURN_MEL_BINS; mel += 1) {
        for (const frame of frames) {
          const difference = Math.abs((features[mel * SMART_TURN_FRAMES + frame] ?? Number.NaN) - (item.values[k] ?? Number.NaN));
          maxDifference = Number.isNaN(difference) ? Number.POSITIVE_INFINITY : Math.max(maxDifference, difference);
          k += 1;
        }
      }
      let sum = 0;
      for (const value of features) sum += value;

      expect(maxDifference, `${item.id}: the largest difference of the 2000 values`).toBeLessThanOrEqual(VALUE_TOLERANCE);
      expect(Math.abs(sum - item.sum), `${item.id}: the difference of the sum`).toBeLessThanOrEqual(SUM_TOLERANCE);
    }
  });
});
