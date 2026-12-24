// Tests of score.ts with a fake model call, a fake clock and a fake audio preparation. No model file, no network.
import { describe, expect, it } from "vitest";
import type { ScorePoint } from "./points.js";
import {
  MAIN_WINDOW_ID,
  MIN_DECISION_N,
  REFERENCE_THRESHOLD,
  REPEATS,
  SCORE_WINDOWS,
  audioSpan,
  median,
  percentileNearestRank,
  resultsText,
  sampleLine,
  scoreSet,
  scoresFileText,
  thresholdCounts,
  type ScoreRun,
  type ScoredPoint,
  type WindowScores,
} from "./score.js";

const MODEL = { file: "smart-turn-v3.2-cpu.onnx", sha256: "2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f" };

function point(overrides: Partial<ScorePoint>): ScorePoint {
  return {
    clipId: "talk",
    wav: "audio/talk.wav",
    turn: 1,
    kind: "turn_end",
    beforeLabel: null,
    afterLabel: null,
    atMs: 3000,
    turnStartMs: 1000,
    limitMs: null,
    ...overrides,
  };
}

const END = point({});
const PAUSE = point({ kind: "pause", beforeLabel: 1, afterLabel: 2, atMs: 2000, limitMs: 2150 });

function scored(kind: "pause" | "turn_end", score: number, extra: Partial<ScoredPoint> = {}): ScoredPoint {
  return {
    clipId: "talk",
    turn: 1,
    kind,
    beforeLabel: kind === "pause" ? 1 : null,
    afterLabel: kind === "pause" ? 2 : null,
    atMs: 2000,
    audioStartMs: 1000,
    audioEndMs: 2000,
    score,
    ...extra,
  };
}

describe("audioSpan", () => {
  it("gives the audio span of each window", () => {
    expect(SCORE_WINDOWS.map((window) => window.id)).toEqual(["pre0-tail0", "pre0-tail200", "pre100-tail0", "pre100-tail200"]);
    expect(MAIN_WINDOW_ID).toBe("pre0-tail0");
    expect(SCORE_WINDOWS.map((window) => audioSpan(END, window, 60000))).toEqual([
      { startMs: 1000, endMs: 3000 },
      { startMs: 1000, endMs: 3200 },
      { startMs: 900, endMs: 3000 },
      { startMs: 900, endMs: 3200 },
    ]);
    // The pre-roll stops at the clip start.
    expect(audioSpan(point({ turnStartMs: 40 }), { preRollMs: 100, tailMs: 0 }, 60000)).toEqual({ startMs: 0, endMs: 3000 });
  });

  it("stops the tail at the next label and at the clip end", () => {
    expect(audioSpan(PAUSE, { preRollMs: 0, tailMs: 200 }, 60000)).toEqual({ startMs: 1000, endMs: 2150 });
    expect(audioSpan(PAUSE, { preRollMs: 0, tailMs: 100 }, 60000)).toEqual({ startMs: 1000, endMs: 2100 });
    expect(audioSpan(END, { preRollMs: 100, tailMs: 200 }, 3120)).toEqual({ startMs: 900, endMs: 3120 });
    expect(audioSpan(PAUSE, { preRollMs: 0, tailMs: 200 }, 2050)).toEqual({ startMs: 1000, endMs: 2050 });
  });
});

describe("scoreSet", () => {
  it("calls infer one time for the warm-up and then for each window, point and repeat", async () => {
    // 5 s of audio; sample i has the value i % 1000, so a slice shows where it starts.
    const samples = new Int16Array(16 * 5000).map((_, i) => i % 1000);
    const prepared: { length: number; first: number }[] = [];
    const features = (audio: Float32Array): Float32Array => {
      prepared.push({ length: audio.length, first: audio[0] ?? Number.NaN });
      return new Float32Array([prepared.length]);
    };
    const inferred: number[] = [];
    const infer = async (input: Float32Array): Promise<number> => {
      inferred.push(input[0] ?? Number.NaN);
      // A different score for each call, so the test shows that the score is the score of the first repeat.
      return inferred.length / 1000;
    };
    let clock = 0;
    const now = (): number => {
      clock += 1;
      return clock * clock;
    };
    const points = [PAUSE, END];

    const run = await scoreSet(points, { samplesOf: () => samples, infer, now, features });

    const calls = 1 + SCORE_WINDOWS.length * points.length * REPEATS;
    expect(REPEATS).toBe(5);
    expect(inferred).toHaveLength(calls);
    expect(prepared).toHaveLength(calls);
    // The warm-up is on no audio, and each model call gets the features of its own preparation.
    expect(prepared[0]).toEqual({ length: 0, first: Number.NaN });
    expect(inferred).toEqual(Array.from({ length: calls }, (_, i) => i + 1));

    // The audio of a point is [startMs * 16, endMs * 16) of the clip.
    const spans = SCORE_WINDOWS.flatMap((window) => points.map((p) => audioSpan(p, window, 5000)));
    const expectedAudio = spans.flatMap((span) =>
      Array.from({ length: REPEATS }, () => ({ length: (span.endMs - span.startMs) * 16, first: ((span.startMs * 16) % 1000) / 32768 })),
    );
    expect(prepared.slice(1)).toEqual(expectedAudio);

    expect(run.windows.map((entry) => entry.window.id)).toEqual(SCORE_WINDOWS.map((window) => window.id));
    run.windows.forEach((entry, w) => {
      expect(entry.points).toHaveLength(points.length);
      entry.points.forEach((p, i) => {
        const firstCall = 1 + (w * points.length + i) * REPEATS + 1;
        expect(p.score).toBe(firstCall / 1000);
        expect([p.audioStartMs, p.audioEndMs]).toEqual([spans[w * points.length + i]?.startMs, spans[w * points.length + i]?.endMs]);
      });
    });

    // The clock gives 1, 4, 9, ...: the warm-up does not call it, and each repeat calls it 3 times.
    const n = SCORE_WINDOWS.length * points.length * REPEATS;
    expect(run.preparationMs).toHaveLength(n);
    expect(run.inferenceMs).toHaveLength(n);
    expect(run.preparationMs[0]).toBe(4 - 1);
    expect(run.inferenceMs[0]).toBe(9 - 4);
    expect(run.preparationMs[1]).toBe(25 - 16);
    expect(run.inferenceMs[1]).toBe(36 - 25);
  });
});

describe("output files", () => {
  it("makes the scores file of a window", () => {
    const scores: WindowScores = {
      window: { id: "pre100-tail200", preRollMs: 100, tailMs: 200 },
      points: [
        scored("pause", 0.0123456789, { audioStartMs: 6841, audioEndMs: 8786, atMs: 8586, turn: 2, clipId: "mid-pause" }),
        scored("turn_end", 0.987654321, { audioStartMs: 6841, audioEndMs: 11172, atMs: 10972, turn: 2, clipId: "mid-pause" }),
      ],
    };
    const text = scoresFileText(MODEL, scores);

    expect(text.endsWith("}\n")).toBe(true);
    expect(text).toContain('\n  "version": 1,\n');
    expect(JSON.parse(text)).toEqual({
      version: 1,
      detector: "smart_turn",
      model: MODEL,
      window: { id: "pre100-tail200", preRollMs: 100, tailMs: 200 },
      points: [
        { clipId: "mid-pause", turn: 2, kind: "pause", beforeLabel: 1, afterLabel: 2, atMs: 8586, audioStartMs: 6841, audioEndMs: 8786, score: 0.0123456789 },
        { clipId: "mid-pause", turn: 2, kind: "turn_end", beforeLabel: null, afterLabel: null, atMs: 10972, audioStartMs: 6841, audioEndMs: 11172, score: 0.987654321 },
      ],
    });
  });

  it("writes the warning lines below n = 20", () => {
    expect(MIN_DECISION_N).toBe(20);
    expect(sampleLine("Turn ends", 6)).toBe("- Turn ends: Warning: n = 6. Do not use these scores for a decision.");
    expect(sampleLine("Labeled pauses", 1)).toBe("- Labeled pauses: Warning: n = 1. Do not use these scores for a decision.");
    expect(sampleLine("Turn ends", 19)).toBe("- Turn ends: Warning: n = 19. Do not use these scores for a decision.");
    expect(sampleLine("Turn ends", 20)).toBe("- Turn ends: n = 20.");
    expect(sampleLine("Turn ends", 25)).toBe("- Turn ends: n = 25.");
    expect(sampleLine("Labeled pauses", 0)).toBe("- Labeled pauses: n = 0.");

    const points = [scored("turn_end", 0.98234567, { atMs: 3950, clipId: "speech-normal" }), scored("pause", 0.014, { atMs: 8586, clipId: "mid-pause", turn: 2 })];
    const run: ScoreRun = {
      windows: SCORE_WINDOWS.map((window) => ({ window, points })),
      preparationMs: [3, 1, 2],
      inferenceMs: [10, 20, 30, 40],
    };
    expect(resultsText(MODEL, run).split("\n")).toEqual([
      `- Model: \`${MODEL.file}\`. SHA-256: \`${MODEL.sha256}\`.`,
      "- Windows: `pre0-tail0` (pre-roll 0 ms, tail 0 ms), `pre0-tail200` (pre-roll 0 ms, tail 200 ms), `pre100-tail0` (pre-roll 100 ms, tail 0 ms), `pre100-tail200` (pre-roll 100 ms, tail 200 ms).",
      "- Turn ends: Warning: n = 1. Do not use these scores for a decision.",
      "- Labeled pauses: Warning: n = 1. Do not use these scores for a decision.",
      "",
      "### Scores",
      "",
      "| Clip | Point | At (ms) | pre0-tail0 | pre0-tail200 | pre100-tail0 | pre100-tail200 |",
      "|---|---|---:|---:|---:|---:|---:|",
      "| speech-normal | end of turn 1 | 3950 | 0.9823 | 0.9823 | 0.9823 | 0.9823 |",
      "| mid-pause | pause 1 to 2 | 8586 | 0.0140 | 0.0140 | 0.0140 | 0.0140 |",
      "",
      "### Reference threshold 0.5",
      "",
      "| Window | Turn ends with a score above 0.5 | Labeled pauses with a score of 0.5 or less |",
      "|---|---:|---:|",
      "| pre0-tail0 | 1/1 | 1/1 |",
      "| pre0-tail200 | 1/1 | 1/1 |",
      "| pre100-tail0 | 1/1 | 1/1 |",
      "| pre100-tail200 | 1/1 | 1/1 |",
      "",
      "### Time",
      "",
      "| Stage | Median (ms) | p90 (ms) | n |",
      "|---|---:|---:|---:|",
      "| Audio preparation | 2.0 | 3.0 | 3 |",
      "| Inference | 25.0 | 40.0 | 4 |",
      "",
    ]);
  });

  it("counts the points above and below the reference threshold", () => {
    expect(REFERENCE_THRESHOLD).toBe(0.5);
    const points = [
      scored("turn_end", 0.98),
      scored("turn_end", 0.5),
      scored("turn_end", 0.33),
      scored("turn_end", 0.5000001),
      scored("pause", 0.5),
      scored("pause", 0.51),
      scored("pause", 0.01),
    ];
    expect(thresholdCounts(points)).toEqual({ endsAbove: 2, ends: 4, pausesAtOrBelow: 2, pauses: 3 });
    expect(thresholdCounts([scored("turn_end", 0.9)])).toEqual({ endsAbove: 1, ends: 1, pausesAtOrBelow: 0, pauses: 0 });

    // A count of 0 points gives n/a in the table.
    const run: ScoreRun = { windows: [{ window: SCORE_WINDOWS[0]!, points: [scored("turn_end", 0.9)] }], preparationMs: [], inferenceMs: [] };
    const lines = resultsText(MODEL, run).split("\n");
    expect(lines).toContain("| pre0-tail0 | 1/1 | n/a |");
    expect(lines).toContain("- Labeled pauses: n = 0.");
    expect(lines).toContain("| Inference | n/a | n/a | 0 |");
  });

  it("gives the median and the nearest-rank p90", () => {
    expect(median([])).toBeNull();
    expect(median([7])).toBe(7);
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(percentileNearestRank([], 90)).toBeNull();
    expect(percentileNearestRank([5], 90)).toBe(5);
    // n = 10: index ceil(9) - 1 = 8.
    expect(percentileNearestRank([10, 9, 8, 7, 6, 5, 4, 3, 2, 1], 90)).toBe(9);
    // n = 140: index ceil(126) - 1 = 125.
    const values = Array.from({ length: 140 }, (_, i) => 140 - i);
    expect(percentileNearestRank(values, 90)).toBe(126);
    expect(median(values)).toBe(70.5);
    // n = 7: index ceil(6.3) - 1 = 6.
    expect(percentileNearestRank([1, 2, 3, 4, 5, 6, 7], 90)).toBe(7);
    expect(percentileNearestRank([1, 2, 3, 4], 50)).toBe(2);
  });
});
