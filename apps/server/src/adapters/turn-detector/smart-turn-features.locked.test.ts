// Locked test of subtask S2 (run 20261228-1511-smartturn). The verifier wrote it before the code.
// The port of the Smart Turn audio preparation is compared with the committed reference file
// spikes/smart-turn/reference/features-reference.json, with the tolerance of spikes/smart-turn/features.test.ts.
// No Python, no network, no model file. The last test loads the module in a child Node.js process
// with no loader (native type stripping), as the worker thread of the adapter does.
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

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, "..", "..", "..", "..", "..");
const featuresFile = path.join(testDir, "smart-turn-features.ts");

interface ReferenceCase {
  readonly id: string;
  readonly wav: string | null;
  readonly startSample: number;
  readonly endSample: number;
  readonly sum: number;
  readonly values: readonly number[];
}

interface ReferenceFile {
  readonly version: number;
  readonly frameStep: number;
  readonly cases: readonly ReferenceCase[];
}

const REFERENCE = JSON.parse(
  readFileSync(path.join(repoRoot, "spikes", "smart-turn", "reference", "features-reference.json"), "utf8"),
) as ReferenceFile;

/** The tolerances of spikes/smart-turn/features.test.ts. */
const VALUE_TOLERANCE = 1e-4;
const SUM_TOLERANCE = 0.01;

function samplesOf(item: ReferenceCase): Int16Array {
  if (item.wav === null) return new Int16Array(item.endSample - item.startSample);
  const wav = parseWav(new Uint8Array(readFileSync(path.join(repoRoot, item.wav))));
  expect(wav.format).toBe("pcm16");
  expect(wav.sampleRate).toBe(16000);
  return (wav.samples as Int16Array).slice(item.startSample, item.endSample);
}

describe("the constants of the Smart Turn features", () => {
  it("are 16000 Hz, 128000 samples, 80 mel bins and 800 frames", () => {
    expect([SMART_TURN_SAMPLE_RATE, SMART_TURN_MAX_SAMPLES, SMART_TURN_MEL_BINS, SMART_TURN_FRAMES]).toEqual([16000, 128000, 80, 800]);
  });
});

describe("pcm16ToFloat32", () => {
  it("divides each sample by 32768", () => {
    expect([...pcm16ToFloat32(Int16Array.from([-32768, -16384, 0, 16384, 32767]))]).toEqual([-1, -0.5, 0, 0.5, 32767 / 32768]);
    expect(pcm16ToFloat32(new Int16Array(0))).toHaveLength(0);
  });
});

describe("fitToEightSeconds", () => {
  it("puts zeros at the start of a short input", () => {
    const fitted = fitToEightSeconds(Float32Array.from([0.25, -0.5, 0.75]));
    expect(fitted).toHaveLength(128000);
    expect(fitted.subarray(0, 128000 - 3).every((value) => value === 0)).toBe(true);
    expect([...fitted.subarray(128000 - 3)]).toEqual([0.25, -0.5, 0.75]);
    expect(fitToEightSeconds(new Float32Array(0)).every((value) => value === 0)).toBe(true);
  });

  it("keeps the last 128000 samples of a long input, and an input of exactly 128000 samples", () => {
    const long = Float32Array.from({ length: 130000 }, (_, i) => i);
    const fitted = fitToEightSeconds(long);
    expect(fitted).toHaveLength(128000);
    expect(fitted[0]).toBe(2000);
    expect(fitted[127999]).toBe(129999);
    const exact = Float32Array.from({ length: 128000 }, (_, i) => (i % 7) / 7);
    expect([...fitToEightSeconds(exact)]).toEqual([...exact]);
  });
});

describe("smartTurnFeatures", () => {
  it("gives 64000 values of -1.5 for a silent input", () => {
    const features = smartTurnFeatures(new Float32Array(16000));
    expect(features).toBeInstanceOf(Float32Array);
    expect(features).toHaveLength(80 * 800);
    expect(features.every((value) => Math.abs(value + 1.5) <= 1e-6)).toBe(true);
  });

  it("gives 64000 finite values for a tone of 1 s and of 10 s", () => {
    for (const seconds of [1, 10]) {
      const tone = Float32Array.from(
        { length: seconds * 16000 },
        (_, i) => 0.3 * Math.sin((2 * Math.PI * 440 * i) / 16000) + 0.05 * Math.sin(i * 0.37),
      );
      const features = smartTurnFeatures(tone);
      expect(features).toHaveLength(64000);
      expect(features.every((value) => Number.isFinite(value))).toBe(true);
    }
  });

  it("is equal to the reference file within 1e-4 for the 3 cases (layout index = mel * 800 + frame)", () => {
    expect(REFERENCE.version).toBe(1);
    expect(REFERENCE.cases.map((item) => item.id)).toEqual(["mid-pause-pause", "speech-normal-10s", "silence-1s"]);
    const frames = Array.from({ length: Math.ceil(800 / REFERENCE.frameStep) }, (_, k) => k * REFERENCE.frameStep);

    for (const item of REFERENCE.cases) {
      const features = smartTurnFeatures(pcm16ToFloat32(samplesOf(item)));
      expect(features).toHaveLength(64000);
      expect(item.values).toHaveLength(80 * frames.length);

      let maxDifference = 0;
      let k = 0;
      for (let mel = 0; mel < 80; mel += 1) {
        for (const frame of frames) {
          const difference = Math.abs((features[mel * 800 + frame] ?? Number.NaN) - (item.values[k] ?? Number.NaN));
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

describe("the module in a Node.js process with no loader", () => {
  it("loads through native type stripping and gives -1.5 for silence", () => {
    const script = [
      `const m = await import(${JSON.stringify(pathToFileURL(featuresFile).href)});`,
      "process.stdout.write(String(m.smartTurnFeatures(new Float32Array(16000))[0]));",
    ].join("\n");
    const env: Record<string, string | undefined> = { ...process.env };
    delete env.NODE_OPTIONS;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: testDir,
      env,
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(child.status, child.stderr).toBe(0);
    const value = Number(child.stdout.trim());
    expect(Math.abs(value + 1.5)).toBeLessThanOrEqual(1e-6);
  }, 90_000);
});
