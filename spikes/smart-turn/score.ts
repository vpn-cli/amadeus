// The score run of the spike: the audio span of each point, the measurement loop, and the output text.
// This module has no file access and no clock: the caller gives the audio, the model call and the clock.
import { pcm16ToFloat32, smartTurnFeatures } from "./features.js";
import type { ScorePoint } from "./points.js";

export interface ScoreWindow {
  readonly id: string;
  /** Audio before the start of the turn. */
  readonly preRollMs: number;
  /** Audio after the point. */
  readonly tailMs: number;
}

/**
 * Test values, not tuned values. 100 ms is the label tolerance of the eval.
 * 200 ms is a test value for the silence after the label.
 */
export const SCORE_WINDOWS: readonly ScoreWindow[] = [
  { id: "pre0-tail0", preRollMs: 0, tailMs: 0 },
  { id: "pre0-tail200", preRollMs: 0, tailMs: 200 },
  { id: "pre100-tail0", preRollMs: 100, tailMs: 0 },
  { id: "pre100-tail200", preRollMs: 100, tailMs: 200 },
];
export const MAIN_WINDOW_ID = "pre0-tail0";
/** The count of measured repeats of each window and point. The score is the score of the first repeat. */
export const REPEATS = 5;
/** The rule of the reference code (inference.py): complete if the probability is more than 0.5. Not a value of this repo. */
export const REFERENCE_THRESHOLD = 0.5;
/** Below this count of points, results.md writes a warning. */
export const MIN_DECISION_N = 20;

/** Samples in 1 ms at 16 kHz. */
const SAMPLES_PER_MS = 16;

export interface ModelInfo {
  readonly file: string;
  readonly sha256: string;
}

/**
 * The audio of a point: from the start of its turn minus the pre-roll, to the point plus the tail.
 * The tail stops at the clip end and, for a pause, at the start of the next label.
 */
export function audioSpan(
  point: ScorePoint,
  window: { readonly preRollMs: number; readonly tailMs: number },
  clipDurationMs: number,
): { startMs: number; endMs: number } {
  const startMs = Math.max(0, point.turnStartMs - window.preRollMs);
  const limits = [point.atMs + window.tailMs, clipDurationMs];
  if (point.limitMs !== null) limits.push(point.limitMs);
  return { startMs, endMs: Math.min(...limits) };
}

/** The duration of a 16 kHz clip in whole ms. */
export function clipDurationMs(samples: Int16Array): number {
  return Math.floor(samples.length / SAMPLES_PER_MS);
}

/** The median. For an even count: the mean of the 2 middle values. Null for no value. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? null;
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/** The nearest-rank percentile: the sorted value at index ceil(percent * n / 100) - 1. Null for no value. */
export function percentileNearestRank(values: readonly number[], percent: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((percent * sorted.length) / 100) - 1));
  return sorted[index] ?? null;
}

export interface ScoredPoint {
  readonly clipId: string;
  readonly turn: number;
  readonly kind: "pause" | "turn_end";
  readonly beforeLabel: number | null;
  readonly afterLabel: number | null;
  readonly atMs: number;
  readonly audioStartMs: number;
  readonly audioEndMs: number;
  readonly score: number;
}

export interface WindowScores {
  readonly window: ScoreWindow;
  readonly points: readonly ScoredPoint[];
}

export interface ScoreRun {
  readonly windows: readonly WindowScores[];
  /** Time of the audio preparation (slice, int16 to float32, log-mel features), in ms. */
  readonly preparationMs: readonly number[];
  /** Time of the model call, in ms. */
  readonly inferenceMs: readonly number[];
}

export interface ScoreSetOptions {
  /** Gives the int16 samples of a clip from its WAV path. */
  readonly samplesOf: (wav: string) => Int16Array;
  /** The model call: the log-mel features in, the probability out. */
  readonly infer: (features: Float32Array) => Promise<number>;
  /** The clock in ms. The real run uses performance.now(). */
  readonly now: () => number;
  readonly windows?: readonly ScoreWindow[];
  readonly repeats?: number;
  /** The audio preparation of the model. The default is smartTurnFeatures of features.ts. */
  readonly features?: (samples: Float32Array) => Float32Array;
}

/**
 * Scores each point in each window.
 * One warm-up inference on silence comes first; its time is not counted.
 * Then for each window, for each point, `repeats` times: t0, features, t1, infer, t2.
 */
export async function scoreSet(points: readonly ScorePoint[], options: ScoreSetOptions): Promise<ScoreRun> {
  const windows = options.windows ?? SCORE_WINDOWS;
  const repeats = options.repeats ?? REPEATS;
  const features = options.features ?? smartTurnFeatures;
  const { infer, now } = options;

  await infer(features(new Float32Array(0)));

  const preparationMs: number[] = [];
  const inferenceMs: number[] = [];
  const result: WindowScores[] = [];
  for (const window of windows) {
    const scored: ScoredPoint[] = [];
    for (const point of points) {
      const samples = options.samplesOf(point.wav);
      const span = audioSpan(point, window, clipDurationMs(samples));
      let first: number | null = null;
      for (let r = 0; r < repeats; r += 1) {
        const t0 = now();
        const input = features(pcm16ToFloat32(samples.subarray(span.startMs * SAMPLES_PER_MS, span.endMs * SAMPLES_PER_MS)));
        const t1 = now();
        const score = await infer(input);
        const t2 = now();
        preparationMs.push(t1 - t0);
        inferenceMs.push(t2 - t1);
        if (first === null) first = score;
      }
      if (first === null) throw new Error("The count of repeats must be 1 or more.");
      scored.push({
        clipId: point.clipId,
        turn: point.turn,
        kind: point.kind,
        beforeLabel: point.beforeLabel,
        afterLabel: point.afterLabel,
        atMs: point.atMs,
        audioStartMs: span.startMs,
        audioEndMs: span.endMs,
        score: first,
      });
    }
    result.push({ window, points: scored });
  }
  return { windows: result, preparationMs, inferenceMs };
}

/** The text of `scores-<window id>.json`: 2-space JSON with a final line end. */
export function scoresFileText(model: ModelInfo, scores: WindowScores): string {
  const file = {
    version: 1,
    detector: "smart_turn",
    model: { file: model.file, sha256: model.sha256 },
    window: { id: scores.window.id, preRollMs: scores.window.preRollMs, tailMs: scores.window.tailMs },
    points: scores.points.map((point) => ({
      clipId: point.clipId,
      turn: point.turn,
      kind: point.kind,
      beforeLabel: point.beforeLabel,
      afterLabel: point.afterLabel,
      atMs: point.atMs,
      audioStartMs: point.audioStartMs,
      audioEndMs: point.audioEndMs,
      score: point.score,
    })),
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** `- Turn ends: n = 25.`, or a warning line for a count from 1 to MIN_DECISION_N - 1. */
export function sampleLine(name: string, count: number): string {
  return count > 0 && count < MIN_DECISION_N
    ? `- ${name}: Warning: n = ${count}. Do not use these scores for a decision.`
    : `- ${name}: n = ${count}.`;
}

function pointName(point: ScoredPoint): string {
  return point.kind === "pause" ? `pause ${point.beforeLabel} to ${point.afterLabel}` : `end of turn ${point.turn}`;
}

function countCell(k: number, n: number): string {
  return n === 0 ? "n/a" : `${k}/${n}`;
}

/** The counts of the reference threshold: turn ends above it, and labeled pauses at or below it. */
export function thresholdCounts(points: readonly ScoredPoint[], threshold: number = REFERENCE_THRESHOLD): {
  endsAbove: number;
  ends: number;
  pausesAtOrBelow: number;
  pauses: number;
} {
  const ends = points.filter((point) => point.kind === "turn_end");
  const pauses = points.filter((point) => point.kind === "pause");
  return {
    endsAbove: ends.filter((point) => point.score > threshold).length,
    ends: ends.length,
    pausesAtOrBelow: pauses.filter((point) => point.score <= threshold).length,
    pauses: pauses.length,
  };
}

function timeCell(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(1);
}

/** The text of `results.md`. It has no date and no time of day. */
export function resultsText(model: ModelInfo, run: ScoreRun): string {
  const windows = run.windows;
  const base = windows[0]?.points ?? [];
  const ends = base.filter((point) => point.kind === "turn_end").length;
  const pauses = base.length - ends;
  const windowList = windows
    .map(({ window }) => `\`${window.id}\` (pre-roll ${window.preRollMs} ms, tail ${window.tailMs} ms)`)
    .join(", ");

  const lines: string[] = [
    `- Model: \`${model.file}\`. SHA-256: \`${model.sha256}\`.`,
    `- Windows: ${windowList}.`,
    sampleLine("Turn ends", ends),
    sampleLine("Labeled pauses", pauses),
    "",
    "### Scores",
    "",
    `| Clip | Point | At (ms) | ${windows.map(({ window }) => window.id).join(" | ")} |`,
    `|---|---|---:|${windows.map(() => "---:").join("|")}|`,
  ];
  base.forEach((point, i) => {
    const scores = windows.map((entry) => (entry.points[i]?.score ?? Number.NaN).toFixed(4));
    lines.push(`| ${point.clipId} | ${pointName(point)} | ${point.atMs} | ${scores.join(" | ")} |`);
  });

  lines.push(
    "",
    `### Reference threshold ${REFERENCE_THRESHOLD}`,
    "",
    `| Window | Turn ends with a score above ${REFERENCE_THRESHOLD} | Labeled pauses with a score of ${REFERENCE_THRESHOLD} or less |`,
    "|---|---:|---:|",
  );
  for (const entry of windows) {
    const counts = thresholdCounts(entry.points);
    lines.push(`| ${entry.window.id} | ${countCell(counts.endsAbove, counts.ends)} | ${countCell(counts.pausesAtOrBelow, counts.pauses)} |`);
  }

  lines.push(
    "",
    "### Time",
    "",
    "| Stage | Median (ms) | p90 (ms) | n |",
    "|---|---:|---:|---:|",
    `| Audio preparation | ${timeCell(median(run.preparationMs))} | ${timeCell(percentileNearestRank(run.preparationMs, 90))} | ${run.preparationMs.length} |`,
    `| Inference | ${timeCell(median(run.inferenceMs))} | ${timeCell(percentileNearestRank(run.inferenceMs, 90))} | ${run.inferenceMs.length} |`,
  );
  return `${lines.join("\n")}\n`;
}
