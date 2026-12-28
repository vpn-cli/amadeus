// Tests of the pure port of the Smart Turn audio preparation (smart-turn-features.ts).
// Each case of spikes/smart-turn/features.test.ts has a ported case here. The reference comparison reads the
// committed file spikes/smart-turn/reference/features-reference.json, with the same rules and the tolerance 1e-4.
// No Python, no network and no model file.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseWav } from "@amadeus/audio";
import { describe, expect, it } from "vitest";
import {
  fitToEightSeconds,
  pcm16ToFloat32,
  SMART_TURN_FRAMES,
  SMART_TURN_MAX_SAMPLES,
  SMART_TURN_MEL_BINS,
  SMART_TURN_SAMPLE_RATE,
  smartTurnFeatures,
} from "./smart-turn-features.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
/** The repo root: apps/server/src/adapters/turn-detector is 5 folders below it. */
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..", "..", "..", "..");
const FEATURES_FILE = path.join(TEST_DIR, "smart-turn-features.ts");
const REFERENCE_FILE = path.join(REPO_ROOT, "spikes", "smart-turn", "reference", "features-reference.json");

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

/** spikes/smart-turn/features-reference.json, made by reference/make-reference.py with the numpy code. */
const REFERENCE = JSON.parse(readFileSync(REFERENCE_FILE, "utf8")) as ReferenceFile;

/** The tolerances of spikes/smart-turn/features.test.ts. */
const VALUE_TOLERANCE = 1e-4;
const SUM_TOLERANCE = 0.01;

function samplesOf(item: ReferenceCase): Int16Array {
  if (item.wav === null) {
    return new Int16Array(item.endSample - item.startSample);
  }
  const wav = parseWav(new Uint8Array(readFileSync(path.join(REPO_ROOT, item.wav))));
  expect(wav.format).toBe("pcm16");
  expect(wav.sampleRate).toBe(SMART_TURN_SAMPLE_RATE);
  return (wav.samples as Int16Array).slice(item.startSample, item.endSample);
}

function tone(seconds: number): Float32Array {
  return Float32Array.from(
    { length: seconds * SMART_TURN_SAMPLE_RATE },
    (_, i) => 0.3 * Math.sin((2 * Math.PI * 440 * i) / SMART_TURN_SAMPLE_RATE) + 0.05 * Math.sin(i * 0.37),
  );
}

describe("fitToEightSeconds", () => {
  it("puts zeros at the start of a short input", () => {
    const fitted = fitToEightSeconds(Float32Array.from([0.25, -0.5, 0.75]));

    expect(fitted).toHaveLength(SMART_TURN_MAX_SAMPLES);
    expect(fitted.subarray(0, SMART_TURN_MAX_SAMPLES - 3).every((value) => value === 0)).toBe(true);
    expect([...fitted.subarray(SMART_TURN_MAX_SAMPLES - 3)]).toEqual([0.25, -0.5, 0.75]);
    expect(fitToEightSeconds(new Float32Array(0))).toHaveLength(SMART_TURN_MAX_SAMPLES);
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

  it("gives a copy and does not change the input", () => {
    const exact = Float32Array.from({ length: 128_000 }, (_, i) => (i % 5) / 5);
    const fitted = fitToEightSeconds(exact);
    fitted[0] = 9;

    expect(exact[0]).toBe(0);
  });
});

describe("smartTurnFeatures", () => {
  it("gives -1.5 for each value of a silent input", () => {
    const features = smartTurnFeatures(new Float32Array(SMART_TURN_SAMPLE_RATE));

    expect(features).toBeInstanceOf(Float32Array);
    expect(features).toHaveLength(SMART_TURN_MEL_BINS * SMART_TURN_FRAMES);
    expect(features.every((value) => Math.abs(value + 1.5) <= 1e-6)).toBe(true);
  });

  it("gives 64000 finite values", () => {
    expect([SMART_TURN_SAMPLE_RATE, SMART_TURN_MAX_SAMPLES, SMART_TURN_MEL_BINS, SMART_TURN_FRAMES]).toEqual([16000, 128000, 80, 800]);
    for (const seconds of [1, 10]) {
      const features = smartTurnFeatures(tone(seconds));

      expect(features).toHaveLength(64_000);
      expect(features.every((value) => Number.isFinite(value))).toBe(true);
    }
  });

  it("uses only the last 8 s of a longer input", () => {
    const long = tone(10);

    expect([...smartTurnFeatures(long)]).toEqual([...smartTurnFeatures(long.slice(long.length - SMART_TURN_MAX_SAMPLES))]);
  });

  it("changes pcm16 to float32 with a division by 32768", () => {
    expect([...pcm16ToFloat32(Int16Array.from([-32768, -16384, 0, 16384, 32767]))]).toEqual([-1, -0.5, 0, 0.5, 32767 / 32768]);
    expect(pcm16ToFloat32(new Int16Array(0))).toHaveLength(0);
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

      expect(maxDifference, `${item.id}: the largest difference of the ${item.values.length} values`).toBeLessThanOrEqual(VALUE_TOLERANCE);
      expect(Math.abs(sum - item.sum), `${item.id}: the difference of the sum`).toBeLessThanOrEqual(SUM_TOLERANCE);
    }
  });
});

describe("smart-turn-features.ts in a Node.js process with no loader", () => {
  it("loads by its file URL through native type stripping and gives -1.5 for silence", () => {
    const script = [
      `const m = await import(${JSON.stringify(pathToFileURL(FEATURES_FILE).href)});`,
      "process.stdout.write(String(m.smartTurnFeatures(new Float32Array(16000))[0]));",
    ].join("\n");
    // No loader: the child does not get the NODE_OPTIONS of the Vitest process.
    const env: Record<string, string | undefined> = { ...process.env };
    delete env.NODE_OPTIONS;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: TEST_DIR,
      env,
      encoding: "utf8",
      timeout: 60_000,
    });

    expect(child.status, child.stderr).toBe(0);
    const value = Number(child.stdout.trim());
    expect(Number.isFinite(value)).toBe(true);
    expect(Math.abs(value + 1.5)).toBeLessThanOrEqual(1e-6);
  }, 90_000);
});
