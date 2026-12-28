// Tests of scripts/smart-turn-measure.ts. They need no model file and no ONNX runtime: createHost gives a real
// SmartTurnWorkerHost with the fake workers of src/adapters/fakes/fake-smart-turn-worker.ts and a small temp file
// in place of the model (the host examines the size and the SHA-256 of that file).
// The run with the real model is the check of a person or of the verifier:
// `pnpm -C apps/server measure:smart-turn --repeats=1` from the repo root.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createFakeSmartTurnWorkers } from "../src/adapters/fakes/fake-smart-turn-worker.js";
import { SmartTurnWorkerHost } from "../src/adapters/turn-detector/smart-turn-host.js";
import { SMART_TURN_MODEL_SHA256, SMART_TURN_REPO_ROOT } from "../src/adapters/turn-detector/smart-turn-files.js";
import type { SmartTurnRunner } from "../src/adapters/turn-detector/smart-turn-worker.js";
import {
  DEFAULT_REPEATS,
  exactWindow,
  type FramePointScore,
  frameWindow,
  MEASURE_EXIT_FAILED,
  MEASURE_EXIT_OK,
  MEASURE_EXIT_USAGE,
  median,
  PARITY_LIMIT,
  parseLabels,
  percentileNearestRank,
  pointsOfSet,
  readSetPoints,
  resolveScoresOut,
  runSmartTurnMeasureCli,
  type ScorePoint,
  scoresFileText,
  SPIKE_PRE100_TAIL0_SCORES,
  SPIKE_WINDOW,
} from "./smart-turn-measure.js";

const SET_AT_MS = [3950, 6629, 9180, 11147, 2713, 8586, 10972];
const DOCS_SCORES_FILE = path.join(SMART_TURN_REPO_ROOT, "docs", "data", "smart-turn-adapter-scores.json");

// The checks of parseDetectorScores and detectorScoreProblems of the evals package (detector-scores.ts),
// copied here: apps/server does not depend on that package.
const DetectorScoresSchema = z.object({
  version: z.literal(1),
  detector: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,39}$/)
    .refine((name) => !["none", "text_rule"].includes(name)),
  points: z.array(
    z.object({
      clipId: z.string().min(1),
      turn: z.number().int().min(1),
      kind: z.enum(["pause", "turn_end"]),
      atMs: z.number().int().min(0),
      score: z.number().min(0).max(1).nullable(),
    }),
  ),
});

function scoresFileProblems(jsonText: string, expected: readonly ScorePoint[]): string[] {
  const parsed = DetectorScoresSchema.safeParse(JSON.parse(jsonText));
  if (!parsed.success) {
    return parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  }
  const key = (p: { clipId: string; turn: number; kind: string; atMs: number }): string =>
    JSON.stringify([p.clipId, p.turn, p.kind, p.atMs]);
  const expectedKeys = new Set(expected.map(key));
  const fileKeys = new Set<string>();
  const problems: string[] = [];
  parsed.data.points.forEach((point, i) => {
    const k = key(point);
    if (fileKeys.has(k)) problems.push(`points[${i}] is in the file two times`);
    else if (!expectedKeys.has(k)) problems.push(`points[${i}] is not a point of the set`);
    fileKeys.add(k);
  });
  for (const point of expected) {
    if (!fileKeys.has(key(point))) problems.push(`no score for ${key(point)}`);
  }
  return problems;
}

interface Io {
  readonly out: string[];
  readonly err: string[];
  readonly text: () => string;
  readonly value: Parameters<typeof runSmartTurnMeasureCli>[1];
}

let dir: string;
let modelPath: string;
let modelExpected: { bytes: number; sha256: string };
let points: ScorePoint[];
/** The count of samples of the exact window of each point. The fake model gives a score by this count. */
let exactLengths: number[];

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "amadeus-smart-turn-measure-"));
  modelPath = path.join(dir, "models", "fake-smart-turn.onnx");
  const bytes = Buffer.from("fake smart turn model for the measure tests\n", "utf8");
  await mkdir(path.dirname(modelPath), { recursive: true });
  await writeFile(modelPath, bytes);
  modelExpected = { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  points = readSetPoints();
  // The script imports the factory at its first run. A load here keeps that time out of the time limit of a test.
  await import("../src/adapters/factory.js");
  exactLengths = points.map((point) => {
    const span = exactWindow(point, SPIKE_WINDOW, Number.POSITIVE_INFINITY);
    return (span.endMs - span.startMs) * 16;
  });
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A fake model: the score of the exact window of point i is spike score i + offsets[i]. Other lengths give frameScore. */
function fakeRunner(offsets: readonly number[] = [], frameScore = 0.5): SmartTurnRunner {
  const byLength = new Map<number, number>();
  exactLengths.forEach((length, i) => {
    byLength.set(length, (SPIKE_PRE100_TAIL0_SCORES[i]?.score ?? 0) + (offsets[i] ?? 0));
  });
  return {
    inputNames: ["input_features"],
    outputNames: ["logits"],
    run: (features: Float32Array) => Promise.resolve(byLength.get(features[0] ?? -1) ?? frameScore),
  };
}

function io(options: { runner?: SmartTurnRunner; env?: Record<string, string | undefined>; expected?: { bytes: number; sha256: string } } = {}): Io & {
  readonly hosts: SmartTurnWorkerHost[];
} {
  const out: string[] = [];
  const err: string[] = [];
  const hosts: SmartTurnWorkerHost[] = [];
  const fakes = createFakeSmartTurnWorkers({
    runner: options.runner ?? fakeRunner(),
    // The fake audio preparation writes the count of samples into feature 0.
    features: (samples) => {
      const features = new Float32Array(80 * 800);
      features[0] = samples.length;
      return features;
    },
  });
  return {
    out,
    err,
    hosts,
    text: () => [...out, ...err].join(""),
    value: {
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
      env: options.env ?? { SMART_TURN_MODEL_PATH: modelPath },
      createHost: (file) => {
        const host = new SmartTurnWorkerHost({
          modelPath: file,
          expected: options.expected ?? modelExpected,
          createWorker: fakes.createWorker,
          env: {},
        });
        hosts.push(host);
        return host;
      },
    },
  };
}

function lines(text: string): string[] {
  return text.split("\n").map((line) => line.trimEnd());
}

function docsFileState(): string | null {
  return existsSync(DOCS_SCORES_FILE) ? readFileSync(DOCS_SCORES_FILE, "utf8") : null;
}

describe("labeled points (port of the spike points.ts)", () => {
  it("parseLabels reads the Audacity lines and skips comment lines", () => {
    expect(parseLabels("# comment\n1.619057\t3.950159\tWhat's up?\n\n5.4\t6.6\n")).toEqual([
      { index: 1, startMs: 1619, endMs: 3950, text: "What's up?" },
      { index: 2, startMs: 5400, endMs: 6600, text: "label_2" },
    ]);
    expect(() => parseLabels("2.0\t1.0\tbad")).toThrow(/Invalid Audacity timestamps/);
  });

  it("pointsOfSet gives exactly the 7 points of the turn-taking set", () => {
    expect(points.map((point) => point.atMs)).toEqual(SET_AT_MS);
    expect(points.map((point) => [point.clipId, point.turn, point.kind])).toEqual([
      ["speech-normal", 1, "turn_end"],
      ["speech-normal", 2, "turn_end"],
      ["speech-normal", 3, "turn_end"],
      ["speech-normal", 4, "turn_end"],
      ["mid-pause", 1, "turn_end"],
      ["mid-pause", 2, "pause"],
      ["mid-pause", 2, "turn_end"],
    ]);
    expect(SPIKE_PRE100_TAIL0_SCORES.map((point) => point.atMs)).toEqual(SET_AT_MS);
    const pause = points[5] as ScorePoint;
    expect([pause.beforeLabel, pause.afterLabel, pause.turnStartMs, pause.limitMs]).toEqual([2, 3, 6941, 9958]);
  });

  it("pointsOfSet uses the turns of the manifest and skips the acks", () => {
    const manifest = JSON.stringify({ clips: [{ wav: "x/a.wav", acks: [2] }, { wav: "x/b.wav", turns: [[1, 2]] }] });
    const labels = "0.1\t0.5\tone\n0.7\t0.8\tack\n1.0\t1.4\tthree\n";
    const result = pointsOfSet(manifest, () => labels);
    expect(result.map((p) => [p.clipId, p.turn, p.kind, p.atMs])).toEqual([
      ["a", 1, "turn_end", 500],
      ["a", 2, "turn_end", 1400],
      ["b", 1, "pause", 500],
      ["b", 1, "turn_end", 800],
    ]);
  });
});

describe("windows", () => {
  it("exactWindow of speech-normal turn 1 is 1519 ms to 3950 ms (samples 24304 to 63200)", () => {
    const span = exactWindow(points[0] as ScorePoint, SPIKE_WINDOW, 13_000);
    expect(span).toEqual({ startMs: 1519, endMs: 3950 });
    expect([span.startMs * 16, span.endMs * 16]).toEqual([24304, 63200]);
  });

  it("exactWindow stops at the clip end and at the next label of a pause", () => {
    expect(exactWindow({ turnStartMs: 50, atMs: 900, limitMs: null }, { preRollMs: 100, tailMs: 200 }, 1000)).toEqual({
      startMs: 0,
      endMs: 1000,
    });
    expect(exactWindow({ turnStartMs: 500, atMs: 900, limitMs: 950 }, { preRollMs: 100, tailMs: 200 }, 5000)).toEqual({
      startMs: 400,
      endMs: 950,
    });
  });

  it("frameWindow of speech-normal turn 1 is 1500 ms to 3960 ms", () => {
    expect(frameWindow({ startMs: 1519, endMs: 3950 })).toEqual({ startMs: 1500, endMs: 3960 });
    expect(frameWindow({ startMs: 1519, endMs: 3950 }, 13_000)).toEqual({ startMs: 1500, endMs: 3960 });
  });

  it("frameWindow keeps whole frames and stops at the last whole frame of the clip", () => {
    expect(frameWindow({ startMs: 1500, endMs: 3960 })).toEqual({ startMs: 1500, endMs: 3960 });
    expect(frameWindow({ startMs: 0, endMs: 1009 }, 1009)).toEqual({ startMs: 0, endMs: 1000 });
  });
});

describe("statistics (port of the spike score.ts)", () => {
  it("median: the middle value, or the mean of the 2 middle values, or null", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([7])).toBe(7);
    expect(median([])).toBeNull();
  });

  it("percentileNearestRank: the sorted value at index ceil(p * n / 100) - 1, or null", () => {
    const values = [10, 1, 9, 2, 8, 3, 7, 4, 6, 5];
    expect(percentileNearestRank(values, 90)).toBe(9);
    expect(percentileNearestRank(values, 99)).toBe(10);
    expect(percentileNearestRank(values, 100)).toBe(10);
    expect(percentileNearestRank(values, 0)).toBe(1);
    expect(percentileNearestRank([5], 90)).toBe(5);
    expect(percentileNearestRank([], 90)).toBeNull();
    // n = 140: p90 is the value at index 125 of the sorted list.
    expect(percentileNearestRank(Array.from({ length: 140 }, (_, i) => i), 90)).toBe(125);
  });
});

describe("scoresFileText", () => {
  it("gives a scores file of version 1 that the checks of the eval accept with 0 problems", () => {
    const framePoints: FramePointScore[] = points.map((point, i) => ({
      clipId: point.clipId,
      turn: point.turn,
      kind: point.kind,
      atMs: point.atMs,
      score: 0.1 * (i + 1),
      frameStartMs: 1500 + 20 * i,
      frameEndMs: 3960 + 20 * i,
    }));
    const text = scoresFileText(framePoints);
    expect(text.endsWith("}\n")).toBe(true);
    expect(scoresFileProblems(text, points)).toEqual([]);
    const json = JSON.parse(text) as Record<string, unknown>;
    expect(json.version).toBe(1);
    expect(json.detector).toBe("smart_turn_adapter");
    expect(json.model).toEqual({
      name: "Smart Turn v3.2",
      file: "smart-turn-v3.2-cpu.onnx",
      revision: "f766f81d3cfdf7737ac64aad813d91bbfd56bf93",
      sha256: SMART_TURN_MODEL_SHA256,
      licence: "BSD-2-Clause",
    });
    expect(json.window).toEqual({ id: "pre100-tail0-frames", preRollMs: 100, tailMs: 0, frameMs: 20 });
    expect((json.points as unknown[])[0]).toEqual({
      clipId: "speech-normal",
      turn: 1,
      kind: "turn_end",
      atMs: 3950,
      score: 0.1,
      frameStartMs: 1500,
      frameEndMs: 3960,
    });
  });
});

describe("runSmartTurnMeasureCli with createHost and fake workers", () => {
  it("has the limit 0.01 and 20 repeats by default", () => {
    expect(PARITY_LIMIT).toBe(0.01);
    expect(DEFAULT_REPEATS).toBe(20);
  });

  it("--help prints the usage and exits 0", async () => {
    const t = io();
    expect(await runSmartTurnMeasureCli(["--help"], t.value)).toBe(MEASURE_EXIT_OK);
    expect(t.out.join("")).toContain("--scores-out=<file>");
    expect(t.hosts).toHaveLength(0);
  });

  it.each([["--nope"], ["--scores-out"], ["--scores-out="], ["--repeats=0"], ["--repeats=x"], ["--repeats"]])(
    "a wrong argument %s gives exit 2 and makes no host",
    async (arg) => {
      const t = io();
      expect(await runSmartTurnMeasureCli([arg], t.value)).toBe(MEASURE_EXIT_USAGE);
      expect(t.err.join("")).toContain("Usage:");
      expect(t.hosts).toHaveLength(0);
    },
  );

  it("an absent model file gives exit 1 and the download command", async () => {
    const t = io({ env: { SMART_TURN_MODEL_PATH: path.join(dir, "absent", "none.onnx") } });
    expect(await runSmartTurnMeasureCli([], t.value)).toBe(MEASURE_EXIT_FAILED);
    expect(t.text()).toContain("pnpm -C apps/server model:smart-turn");
    expect(t.text()).toContain(path.join(dir, "absent", "none.onnx"));
    expect(t.hosts).toHaveLength(0);
  });

  it("a model file with a wrong SHA-256 gives exit 1 (run failure) and closes the host", async () => {
    const t = io({ expected: { bytes: modelExpected.bytes, sha256: "0".repeat(64) } });
    expect(await runSmartTurnMeasureCli(["--repeats=1"], t.value)).toBe(MEASURE_EXIT_FAILED);
    expect(t.text()).toContain("run failure");
    expect(t.text()).toContain("SHA-256");
    expect(t.hosts[0]?.stats.workerAlive).toBe(false);
  });

  it("a pass run without --scores-out writes no file and prints the 3 parts", async () => {
    const before = await readdir(dir);
    const docsBefore = docsFileState();
    const t = io({ runner: fakeRunner([0.004, 0, 0, 0, 0, -0.003, 0], 0.25) });
    expect(await runSmartTurnMeasureCli([], t.value)).toBe(MEASURE_EXIT_OK);
    expect(t.err).toEqual([]);
    const out = lines(t.out.join(""));

    expect(out.filter((line) => /^PARITY /.test(line))).toEqual([
      "PARITY points=7 max_difference=0.0040 limit=0.01 result=pass",
    ]);
    const parity = out.indexOf("| Clip | Point | At (ms) | Spike score | Adapter score | Difference |");
    expect(out[parity + 1]).toBe("|---|---|---:|---:|---:|---:|");
    expect(out.slice(parity + 2, parity + 9)).toEqual([
      "| speech-normal | end of turn 1 | 3950 | 0.9730 | 0.9770 | 0.0040 |",
      "| speech-normal | end of turn 2 | 6629 | 0.9809 | 0.9809 | 0.0000 |",
      "| speech-normal | end of turn 3 | 9180 | 0.9619 | 0.9619 | 0.0000 |",
      "| speech-normal | end of turn 4 | 11147 | 0.9647 | 0.9647 | 0.0000 |",
      "| mid-pause | end of turn 1 | 2713 | 0.6614 | 0.6614 | 0.0000 |",
      "| mid-pause | pause 2 to 3 | 8586 | 0.0327 | 0.0297 | 0.0030 |",
      "| mid-pause | end of turn 2 | 10972 | 0.9228 | 0.9228 | 0.0000 |",
    ]);

    const frames = out.indexOf("| Clip | Point | At (ms) | Frame score |");
    expect(out[frames + 1]).toBe("|---|---|---:|---:|");
    expect(out.slice(frames + 2, frames + 9)).toEqual(
      points.map((point, i) => {
        const name = point.kind === "pause" ? "pause 2 to 3" : `end of turn ${point.turn}`;
        return `| ${point.clipId} | ${name} | ${SET_AT_MS[i]} | 0.2500 |`;
      }),
    );
    expect(out).toContain("| speech-normal | end of turn 1 | 1500 to 3960 |");
    expect(out.filter((line) => line.startsWith("SCORES file="))).toEqual([]);

    const time = out.indexOf("| Stage | Median (ms) | p90 (ms) | n |");
    expect(out[time + 1]).toBe("|---|---:|---:|---:|");
    const rows = out.slice(time + 2, time + 5);
    expect(rows.map((row) => /^\| ([A-Za-z ]+) \| [0-9.]+ \| [0-9.]+ \| (\d+) \|$/.exec(row)?.slice(1))).toEqual([
      ["Audio preparation", "140"],
      ["Inference", "140"],
      ["Score call", "140"],
    ]);
    expect(out.filter((line) => /^- Score calls of more than 300 ms: [0-9]+ of 140[.]$/.test(line))).toHaveLength(1);
    expect(
      out.filter((line) => /^- Event-loop delay: max [0-9.]+ ms, p99 [0-9.]+ ms [(]n = [0-9]+ samples[)][.]$/.test(line)),
    ).toHaveLength(1);

    // No file: the temp folder and the scores file of docs/data/ are as before the run.
    expect(await readdir(dir)).toEqual(before);
    expect(docsFileState()).toBe(docsBefore);
    expect(t.hosts[0]?.stats.workerAlive).toBe(false);
  });

  it("a fake score that differs by 0.02 gives result=fail and exit 1, with no frame and no time part", async () => {
    const t = io({ runner: fakeRunner([0, 0, 0, 0, 0.02, 0, 0]) });
    const scoresOut = path.join(dir, "fail", "scores.json");
    expect(await runSmartTurnMeasureCli([`--scores-out=${scoresOut}`, "--repeats=1"], t.value)).toBe(MEASURE_EXIT_FAILED);
    const out = lines(t.out.join(""));
    expect(out.filter((line) => /^PARITY /.test(line))).toEqual([
      "PARITY points=7 max_difference=0.0200 limit=0.01 result=fail",
    ]);
    expect(out).toContain("| mid-pause | end of turn 1 | 2713 | 0.6614 | 0.6814 | 0.0200 |");
    expect(t.err.join("")).toContain("parity fail");
    expect(t.err.join("")).toContain("mid-pause end of turn 1");
    expect(out).not.toContain("## Frame scores");
    expect(out).not.toContain("## Time");
    expect(existsSync(scoresOut)).toBe(false);
    expect(t.hosts[0]?.stats.workerAlive).toBe(false);
  });

  it.each([["equals"], ["space"]])(
    "--scores-out (%s form) writes the scores file and prints its absolute path; --repeats=1 gives n = 7",
    async (form) => {
      const t = io({ runner: fakeRunner([], 0.6) });
      const scoresOut = path.join(dir, `out-${form}`, "scores.json");
      const args = form === "equals" ? [`--scores-out=${scoresOut}`] : ["--scores-out", scoresOut];
      expect(await runSmartTurnMeasureCli([...args, "--repeats=1"], t.value)).toBe(MEASURE_EXIT_OK);
      const out = lines(t.out.join(""));
      expect(out.filter((line) => line.startsWith("SCORES file="))).toEqual([
        `SCORES file=${path.resolve(scoresOut)} detector=smart_turn_adapter points=7`,
      ]);
      const text = await readFile(scoresOut, "utf8");
      expect(scoresFileProblems(text, points)).toEqual([]);
      const json = JSON.parse(text) as { window: unknown; points: { score: number; frameStartMs: number; frameEndMs: number }[] };
      expect(json.window).toEqual({ id: "pre100-tail0-frames", preRollMs: 100, tailMs: 0, frameMs: 20 });
      expect(json.points.map((point) => point.score)).toEqual(Array(7).fill(0.6));
      expect([json.points[0]?.frameStartMs, json.points[0]?.frameEndMs]).toEqual([1500, 3960]);
      expect(json.points.every((point) => point.frameStartMs % 20 === 0 && point.frameEndMs % 20 === 0)).toBe(true);
      expect(out.filter((line) => /^\| (Audio preparation|Inference|Score call) \| .* \| 7 \|$/.test(line))).toHaveLength(3);
      expect(out.filter((line) => /^- Score calls of more than 300 ms: [0-9]+ of 7[.]$/.test(line))).toHaveLength(1);
    },
  );

  it("a relative --scores-out resolves from the repo root, and an absolute one stays", () => {
    expect(resolveScoresOut("docs/data/x.json")).toBe(path.join(SMART_TURN_REPO_ROOT, "docs", "data", "x.json"));
    const absolute = path.join(dir, "abs", "scores.json");
    expect(resolveScoresOut(absolute)).toBe(path.resolve(absolute));
  });
});
