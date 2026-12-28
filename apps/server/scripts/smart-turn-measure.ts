// Measurement of the Smart Turn adapter and its worker thread. It needs no key and no network.
// Run it from the repo root:
//   pnpm -C apps/server measure:smart-turn
//   pnpm -C apps/server measure:smart-turn --scores-out=<file> --repeats=20
//
// The script uses the adapter (src/adapters/turn-detector/smart-turn.ts) and its host and worker
// (smart-turn-host.ts, smart-turn-worker.ts). It does not use the code of the spike.
// The model path comes from SMART_TURN_MODEL_PATH, through loadSmartTurnModelPath of src/adapters/factory.ts.
// The labeled points come from the turn-taking manifest of the evals package and the .labels.txt files of fixtures/audio/.
//
// The output is Markdown in 3 parts:
// 1. Parity: host.score on the exact samples of the spike window pre100-tail0 at each of the 7 points.
//    Each difference to the spike score must be PARITY_LIMIT or less. Else the script stops with exit 1.
// 2. Frame scores: 1 session for each point gets the window as 640 B frames (startTurn, push), then 1 score call.
//    The window bounds round to whole 20 ms frames. With --scores-out, the scores go to a scores file of version 1.
// 3. Time: 1 warm-up call, then repeats x 7 session.score calls, with the event-loop delay of the main thread.
//
// Exit codes: 0 pass, 1 parity fail or run failure (for example no model file), 2 usage error.
//
// Ports of the spike rules (the script imports no file of the spike and no file of the evals package):
// - parseLabels and pointsOfSet: spikes/smart-turn/points.ts.
// - exactWindow (audioSpan), median and percentileNearestRank: spikes/smart-turn/score.ts.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseWav } from "@amadeus/audio";
import type { TurnDetectorInput } from "../src/adapters/types.js";
import { SmartTurnTurnDetectorAdapter, SmartTurnTurnDetectorSession } from "../src/adapters/turn-detector/smart-turn.js";
import { SmartTurnWorkerHost } from "../src/adapters/turn-detector/smart-turn-host.js";
import {
  SMART_TURN_DOWNLOAD_COMMAND,
  SMART_TURN_LICENCE,
  SMART_TURN_MODEL_FILE,
  SMART_TURN_MODEL_NAME,
  SMART_TURN_MODEL_REVISION,
  SMART_TURN_MODEL_SHA256,
  SMART_TURN_REPO_ROOT,
} from "../src/adapters/turn-detector/smart-turn-files.js";

const SCRIPT_FILE = fileURLToPath(import.meta.url);
const PREFIX = "smart-turn-measure:";

export const MEASURE_EXIT_OK = 0;
export const MEASURE_EXIT_FAILED = 1;
export const MEASURE_EXIT_USAGE = 2;

/** The maximum difference between an adapter score and the spike score at the same exact samples. */
export const PARITY_LIMIT = 0.01;
/** The count of measured score calls of each point in the time part. */
export const DEFAULT_REPEATS = 20;
/** The default time limit of 1 score call (DEFAULT_TURN_DETECTOR_TIMEOUT_MS), in ms. The time part counts the calls above it. */
export const SLOW_CALL_MS = 300;
/** The resolution of monitorEventLoopDelay, in ms. */
export const EVENT_LOOP_RESOLUTION_MS = 10;
/** The detector name of the scores file. */
export const SCORES_DETECTOR = "smart_turn_adapter";
/** The window of the spike: 100 ms before the start of the turn, no audio after the point. */
export const SPIKE_WINDOW = Object.freeze({ id: "pre100-tail0", preRollMs: 100, tailMs: 0 });
/** The length of 1 mic frame, in ms. */
export const FRAME_MS = 20;

/** Samples in 1 ms at 16 kHz. */
const SAMPLES_PER_MS = 16;
const FRAME_SAMPLES = FRAME_MS * SAMPLES_PER_MS;
const SAMPLE_RATE = 16_000;

/** The spike scores of the window pre100-tail0 (spikes/smart-turn/README.md, section "Scores"). */
export const SPIKE_PRE100_TAIL0_SCORES: readonly {
  readonly clipId: string;
  readonly turn: number;
  readonly kind: "pause" | "turn_end";
  readonly atMs: number;
  readonly score: number;
}[] = Object.freeze([
  { clipId: "speech-normal", turn: 1, kind: "turn_end", atMs: 3950, score: 0.973 },
  { clipId: "speech-normal", turn: 2, kind: "turn_end", atMs: 6629, score: 0.9809 },
  { clipId: "speech-normal", turn: 3, kind: "turn_end", atMs: 9180, score: 0.9619 },
  { clipId: "speech-normal", turn: 4, kind: "turn_end", atMs: 11147, score: 0.9647 },
  { clipId: "mid-pause", turn: 1, kind: "turn_end", atMs: 2713, score: 0.6614 },
  { clipId: "mid-pause", turn: 2, kind: "pause", atMs: 8586, score: 0.0327 },
  { clipId: "mid-pause", turn: 2, kind: "turn_end", atMs: 10972, score: 0.9228 },
]);

// --- Labeled points (port of spikes/smart-turn/points.ts) ---

export interface Label {
  /** 1-based index of the label line (comment lines and empty lines are not counted). */
  readonly index: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
}

export interface ScorePoint {
  /** The file name of the WAV file without `.wav`. */
  readonly clipId: string;
  /** The WAV path from the repo root, as in the manifest. */
  readonly wav: string;
  /** 1-based index of the turn in the clip. */
  readonly turn: number;
  readonly kind: "pause" | "turn_end";
  /** For a pause: the label before the gap. For a turn end: null. */
  readonly beforeLabel: number | null;
  /** For a pause: the label after the gap. For a turn end: null. */
  readonly afterLabel: number | null;
  /** The end of the label before the gap, or the end of the last label of the turn. */
  readonly atMs: number;
  /** The start of the first label of the turn. */
  readonly turnStartMs: number;
  /** For a pause: the start of the label after the gap. For a turn end: null. */
  readonly limitMs: number | null;
}

/** Parses an Audacity label file: `start seconds <whitespace> end seconds <whitespace> text`. */
export function parseLabels(text: string): Label[] {
  const labels: Label[] = [];
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]?.trim() ?? "";
    if (raw.length === 0 || raw.startsWith("#")) continue;
    const match = /^(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(raw);
    if (!match) throw new Error(`Invalid Audacity label on line ${i + 1}: "${raw}"`);
    const startSec = Number(match[1]);
    const endSec = Number(match[2]);
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec < startSec) {
      throw new Error(`Invalid Audacity timestamps on line ${i + 1}: "${raw}"`);
    }
    const index = labels.length + 1;
    labels.push({
      index,
      startMs: Math.round(startSec * 1000),
      endMs: Math.round(endSec * 1000),
      text: (match[3] ?? "").trim() || `label_${index}`,
    });
  }
  return labels;
}

interface ManifestClip {
  readonly wav: string;
  readonly turns?: readonly (readonly number[])[] | undefined;
  readonly acks?: readonly number[] | undefined;
}

function isIndexList(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((item) => Number.isInteger(item) && (item as number) > 0);
}

function readManifest(manifestJson: string): ManifestClip[] {
  const json: unknown = JSON.parse(manifestJson);
  const clips = (json as { clips?: unknown } | null)?.clips;
  if (!Array.isArray(clips)) throw new Error("The manifest has no array `clips`.");
  return clips.map((clip: unknown, i) => {
    const entry = clip as { wav?: unknown; turns?: unknown; acks?: unknown } | null;
    if (typeof entry?.wav !== "string" || !entry.wav.endsWith(".wav")) {
      throw new Error(`clips[${i}]: the field \`wav\` must be a path that ends with .wav`);
    }
    if (
      entry.turns !== undefined &&
      !(Array.isArray(entry.turns) && entry.turns.every((group) => isIndexList(group) && group.length > 0))
    ) {
      throw new Error(`clips[${i}]: the field \`turns\` must be groups of label indexes`);
    }
    if (entry.acks !== undefined && !isIndexList(entry.acks)) {
      throw new Error(`clips[${i}]: the field \`acks\` must be label indexes`);
    }
    return { wav: entry.wav, turns: entry.turns as number[][] | undefined, acks: entry.acks };
  });
}

function clipIdOf(wav: string): string {
  const name = wav.split("/").at(-1) ?? wav;
  return name.slice(0, -".wav".length);
}

/**
 * Gives the points of the set, in manifest sequence, then turn sequence:
 * one `pause` for each gap between 2 consecutive labels of a turn, then one `turn_end`.
 * `labelsTextOf` gets the WAV path of a clip and gives the text of its `<clip>.labels.txt`.
 */
export function pointsOfSet(manifestJson: string, labelsTextOf: (wav: string) => string): ScorePoint[] {
  const points: ScorePoint[] = [];
  for (const clip of readManifest(manifestJson)) {
    const clipId = clipIdOf(clip.wav);
    const labels = parseLabels(labelsTextOf(clip.wav));
    const labelAt = (index: number): Label => {
      const label = labels[index - 1];
      if (label === undefined) {
        throw new Error(`${clipId}: label ${index} is out of range (the clip has ${labels.length} labels)`);
      }
      return label;
    };
    const acks = new Set(clip.acks ?? []);
    const groups = clip.turns ?? labels.filter((label) => !acks.has(label.index)).map((label) => [label.index]);

    groups.forEach((group, g) => {
      const turn = g + 1;
      const first = labelAt(group[0] ?? 0);
      for (let i = 1; i < group.length; i += 1) {
        const before = labelAt(group[i - 1] ?? 0);
        const after = labelAt(group[i] ?? 0);
        points.push({
          clipId,
          wav: clip.wav,
          turn,
          kind: "pause",
          beforeLabel: before.index,
          afterLabel: after.index,
          atMs: before.endMs,
          turnStartMs: first.startMs,
          limitMs: after.startMs,
        });
      }
      const last = labelAt(group.at(-1) ?? 0);
      points.push({
        clipId,
        wav: clip.wav,
        turn,
        kind: "turn_end",
        beforeLabel: null,
        afterLabel: null,
        atMs: last.endMs,
        turnStartMs: first.startMs,
        limitMs: null,
      });
    });
  }
  return points;
}

// --- Windows (port of audioSpan of spikes/smart-turn/score.ts) ---

export interface MsSpan {
  readonly startMs: number;
  readonly endMs: number;
}

/**
 * The exact audio of a point: from the start of its turn minus the pre-roll, to the point plus the tail.
 * The tail stops at the clip end and, for a pause, at the start of the next label.
 * The samples are [startMs * 16, endMs * 16).
 */
export function exactWindow(
  point: Pick<ScorePoint, "turnStartMs" | "atMs" | "limitMs">,
  window: { readonly preRollMs: number; readonly tailMs: number },
  clipDurationMs: number,
): MsSpan {
  const startMs = Math.max(0, point.turnStartMs - window.preRollMs);
  const limits = [point.atMs + window.tailMs, clipDurationMs];
  if (point.limitMs !== null) limits.push(point.limitMs);
  return { startMs, endMs: Math.min(...limits) };
}

/**
 * The window on whole 20 ms frames: the start rounds down and the end rounds up.
 * The end stops at the last whole frame of the clip.
 */
export function frameWindow(span: MsSpan, clipDurationMs: number = Number.POSITIVE_INFINITY): MsSpan {
  const startMs = Math.max(0, Math.floor(span.startMs / FRAME_MS) * FRAME_MS);
  const lastFrameEndMs = Number.isFinite(clipDurationMs)
    ? Math.floor(clipDurationMs / FRAME_MS) * FRAME_MS
    : Number.POSITIVE_INFINITY;
  return { startMs, endMs: Math.min(Math.ceil(span.endMs / FRAME_MS) * FRAME_MS, lastFrameEndMs) };
}

/** The duration of a 16 kHz clip in whole ms. */
export function clipDurationMs(samples: Int16Array): number {
  return Math.floor(samples.length / SAMPLES_PER_MS);
}

// --- Statistics (port of spikes/smart-turn/score.ts) ---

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

// --- Output text ---

/** `end of turn <t>` or `pause <a> to <b>`: the point names of the spike README. */
export function pointName(point: Pick<ScorePoint, "kind" | "turn" | "beforeLabel" | "afterLabel">): string {
  return point.kind === "pause" ? `pause ${point.beforeLabel} to ${point.afterLabel}` : `end of turn ${point.turn}`;
}

export interface FramePointScore {
  readonly clipId: string;
  readonly turn: number;
  readonly kind: "pause" | "turn_end";
  /** The labeled time of the point. */
  readonly atMs: number;
  readonly score: number;
  readonly frameStartMs: number;
  readonly frameEndMs: number;
}

/** The text of the scores file: version 1, detector smart_turn_adapter, 2-space JSON with a final line end. */
export function scoresFileText(points: readonly FramePointScore[]): string {
  const file = {
    version: 1,
    detector: SCORES_DETECTOR,
    model: {
      name: SMART_TURN_MODEL_NAME,
      file: SMART_TURN_MODEL_FILE,
      revision: SMART_TURN_MODEL_REVISION,
      sha256: SMART_TURN_MODEL_SHA256,
      licence: SMART_TURN_LICENCE,
    },
    window: { id: `${SPIKE_WINDOW.id}-frames`, preRollMs: SPIKE_WINDOW.preRollMs, tailMs: SPIKE_WINDOW.tailMs, frameMs: FRAME_MS },
    points: points.map((point) => ({
      clipId: point.clipId,
      turn: point.turn,
      kind: point.kind,
      atMs: point.atMs,
      score: point.score,
      frameStartMs: point.frameStartMs,
      frameEndMs: point.frameEndMs,
    })),
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

function timeCell(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(1);
}

function timeRow(name: string, values: readonly number[]): string {
  return `| ${name} | ${timeCell(median(values))} | ${timeCell(percentileNearestRank(values, 90))} | ${values.length} |`;
}

// --- Command line ---

/** The part of SmartTurnWorkerHost that the script uses. SmartTurnWorkerHost fits it. */
export type SmartTurnMeasureHost = Pick<SmartTurnWorkerHost, "ready" | "score" | "close">;

export interface SmartTurnMeasureIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** Default: process.env. */
  readonly env?: Record<string, string | undefined>;
  /** Default: (modelPath) => new SmartTurnWorkerHost({ modelPath }). */
  readonly createHost?: (modelPath: string) => SmartTurnMeasureHost;
}

const USAGE = `Usage: pnpm -C apps/server measure:smart-turn [--scores-out=<file>] [--repeats=<n>]
  --scores-out=<file>  Writes the frame scores as a scores file of version 1 (detector ${SCORES_DETECTOR}).
                       The form --scores-out <file> is also accepted. A relative path resolves from the repo root.
                       Without this option, the script writes no file.
  --repeats=<n>        The measured score calls of each of the 7 points in the time part. Default: ${DEFAULT_REPEATS}.
  --help               Shows this text.
The model path comes from SMART_TURN_MODEL_PATH. Exit codes: 0 pass, 1 parity fail or run failure, 2 usage error.
`;

type Parsed =
  | { readonly kind: "help" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "run"; readonly scoresOut: string | null; readonly repeats: number };

function parseArgs(argv: readonly string[]): Parsed {
  let scoresOut: string | null = null;
  let repeats = DEFAULT_REPEATS;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--help") {
      return { kind: "help" };
    }
    let value: string | undefined;
    let name: string;
    if (arg === "--scores-out" || arg === "--repeats") {
      name = arg;
      value = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--scores-out=")) {
      name = "--scores-out";
      value = arg.slice("--scores-out=".length);
    } else if (arg.startsWith("--repeats=")) {
      name = "--repeats";
      value = arg.slice("--repeats=".length);
    } else {
      return { kind: "error", message: `${PREFIX} wrong argument: ${arg}` };
    }
    if (value === undefined || value.trim() === "" || value.startsWith("--")) {
      return { kind: "error", message: `${PREFIX} the option ${name} needs a value` };
    }
    if (name === "--scores-out") {
      scoresOut = value.trim();
    } else {
      if (!/^[0-9]+$/.test(value.trim()) || Number(value) < 1) {
        return { kind: "error", message: `${PREFIX} --repeats must be a whole number of 1 or more, not "${value}"` };
      }
      repeats = Number(value);
    }
  }
  return { kind: "run", scoresOut, repeats };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface Clip {
  readonly samples: Int16Array;
  readonly durationMs: number;
}

function readClip(wav: string): Clip {
  const file = path.resolve(SMART_TURN_REPO_ROOT, wav);
  const parsed = parseWav(new Uint8Array(readFileSync(file)));
  if (parsed.format !== "pcm16" || parsed.sampleRate !== SAMPLE_RATE || parsed.channels !== 1) {
    throw new Error(
      `${wav} is ${parsed.format} ${parsed.sampleRate} Hz with ${parsed.channels} channels, not pcm16 ${SAMPLE_RATE} Hz mono.`,
    );
  }
  const samples = parsed.samples as Int16Array;
  return { samples, durationMs: clipDurationMs(samples) };
}

/** The absolute path of a --scores-out value. A relative value resolves from the repo root. */
export function resolveScoresOut(value: string): string {
  return path.resolve(SMART_TURN_REPO_ROOT, value);
}

/** The 7 labeled points of the turn-taking set, in the sequence of SPIKE_PRE100_TAIL0_SCORES. */
export function readSetPoints(): ScorePoint[] {
  const manifest = readFileSync(path.join(SMART_TURN_REPO_ROOT, "packages", "evals", "turn-taking", "clips.json"), "utf8");
  return pointsOfSet(manifest, (wav) =>
    readFileSync(path.resolve(SMART_TURN_REPO_ROOT, wav.replace(/\.wav$/, ".labels.txt")), "utf8"),
  );
}

/** 640 B PCM16LE frames of the samples. The count of samples must be a multiple of 320. */
function toFrames(samples: Int16Array): Uint8Array[] {
  const frames: Uint8Array[] = [];
  for (let offset = 0; offset + FRAME_SAMPLES <= samples.length; offset += FRAME_SAMPLES) {
    const frame = new Uint8Array(FRAME_SAMPLES * 2);
    const view = new DataView(frame.buffer);
    for (let i = 0; i < FRAME_SAMPLES; i += 1) {
      view.setInt16(2 * i, samples[offset + i] ?? 0, true);
    }
    frames.push(frame);
  }
  return frames;
}

function scoreInput(turnId: number): TurnDetectorInput {
  return { turnId, transcript: "", silenceMs: 0 };
}

async function measure(
  host: SmartTurnMeasureHost,
  options: { readonly scoresOut: string | null; readonly repeats: number },
  io: SmartTurnMeasureIo,
): Promise<number> {
  const points = readSetPoints();
  if (points.length !== SPIKE_PRE100_TAIL0_SCORES.length) {
    throw new Error(`The set has ${points.length} labeled points, not ${SPIKE_PRE100_TAIL0_SCORES.length}.`);
  }
  points.forEach((point, i) => {
    const spike = SPIKE_PRE100_TAIL0_SCORES[i];
    if (
      spike === undefined ||
      spike.clipId !== point.clipId ||
      spike.turn !== point.turn ||
      spike.kind !== point.kind ||
      spike.atMs !== point.atMs
    ) {
      throw new Error(`Point ${i + 1} of the set (${point.clipId} ${pointName(point)} at ${point.atMs} ms) has no spike score.`);
    }
  });
  const clips = new Map<string, Clip>();
  const clipOf = (point: ScorePoint): Clip => {
    let clip = clips.get(point.wav);
    if (clip === undefined) {
      clip = readClip(point.wav);
      clips.set(point.wav, clip);
    }
    return clip;
  };

  await host.ready();
  const signal = new AbortController().signal;

  // 1. Parity: the exact samples of the spike window.
  const lines: string[] = [
    "## Parity",
    "",
    `The adapter host scores the exact samples of the spike window ${SPIKE_WINDOW.id} (pre-roll ${SPIKE_WINDOW.preRollMs} ms, tail ${SPIKE_WINDOW.tailMs} ms).`,
    "",
    "| Clip | Point | At (ms) | Spike score | Adapter score | Difference |",
    "|---|---|---:|---:|---:|---:|",
  ];
  let maxDifference = 0;
  let worst = "";
  for (const [i, point] of points.entries()) {
    const spike = (SPIKE_PRE100_TAIL0_SCORES[i] as { readonly score: number }).score;
    const clip = clipOf(point);
    const span = exactWindow(point, SPIKE_WINDOW, clip.durationMs);
    const samples = clip.samples.slice(span.startMs * SAMPLES_PER_MS, span.endMs * SAMPLES_PER_MS);
    const result = await host.score({}, samples, signal);
    const difference = Math.abs(result.probability - spike);
    if (difference > maxDifference) {
      maxDifference = difference;
      worst = `${point.clipId} ${pointName(point)} (samples ${span.startMs * SAMPLES_PER_MS} to ${span.endMs * SAMPLES_PER_MS})`;
    }
    lines.push(
      `| ${point.clipId} | ${pointName(point)} | ${point.atMs} | ${spike.toFixed(4)} | ${result.probability.toFixed(4)} | ${difference.toFixed(4)} |`,
    );
  }
  const parityPass = maxDifference <= PARITY_LIMIT;
  lines.push(
    "",
    `PARITY points=${points.length} max_difference=${maxDifference.toFixed(4)} limit=${PARITY_LIMIT} result=${parityPass ? "pass" : "fail"}`,
  );
  if (!parityPass) {
    io.stdout(`${lines.join("\n")}\n`);
    io.stderr(
      `${PREFIX} parity fail: the largest difference is ${maxDifference.toFixed(4)} at ${worst}, more than the limit ${PARITY_LIMIT}. ` +
        "The adapter does not give the spike score for the same samples. Examine the audio preparation and the model file. Do not change the limit.\n",
    );
    return MEASURE_EXIT_FAILED;
  }

  // 2. Frame scores: 1 session for each point, the window as 640 B frames.
  const adapter = new SmartTurnTurnDetectorAdapter({ host });
  const sessions: SmartTurnTurnDetectorSession[] = [];
  const frameScores: FramePointScore[] = [];
  lines.push(
    "",
    "## Frame scores",
    "",
    `Each point has 1 adapter session. It gets the window ${SPIKE_WINDOW.id} on whole ${FRAME_MS} ms frames as 640 B frames (startTurn, push), then 1 score call.`,
    "",
    "| Clip | Point | At (ms) | Frame score |",
    "|---|---|---:|---:|",
  );
  try {
    for (const [i, point] of points.entries()) {
      const clip = clipOf(point);
      const frames = frameWindow(exactWindow(point, SPIKE_WINDOW, clip.durationMs), clip.durationMs);
      const opened = await adapter.open();
      if (!(opened instanceof SmartTurnTurnDetectorSession)) {
        throw new Error("The Smart Turn adapter gave a session of another class.");
      }
      sessions.push(opened);
      const turnId = i + 1;
      opened.startTurn(turnId);
      for (const frame of toFrames(clip.samples.slice(frames.startMs * SAMPLES_PER_MS, frames.endMs * SAMPLES_PER_MS))) {
        opened.push(frame);
      }
      const score = await opened.score(scoreInput(turnId), signal);
      if (score === null) {
        throw new Error(`The session gave no score for ${point.clipId} ${pointName(point)}.`);
      }
      frameScores.push({
        clipId: point.clipId,
        turn: point.turn,
        kind: point.kind,
        atMs: point.atMs,
        score,
        frameStartMs: frames.startMs,
        frameEndMs: frames.endMs,
      });
      lines.push(`| ${point.clipId} | ${pointName(point)} | ${point.atMs} | ${score.toFixed(4)} |`);
    }
    lines.push("");
    lines.push(
      "| Clip | Point | Frames (ms) |",
      "|---|---|---|",
      ...frameScores.map((entry, i) => {
        const point = points[i] as ScorePoint;
        return `| ${entry.clipId} | ${pointName(point)} | ${entry.frameStartMs} to ${entry.frameEndMs} |`;
      }),
    );
    if (options.scoresOut !== null) {
      const file = resolveScoresOut(options.scoresOut);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, scoresFileText(frameScores));
      lines.push("", `SCORES file=${file} detector=${SCORES_DETECTOR} points=${frameScores.length}`);
    }

    // 3. Time: 1 warm-up call, then repeats x 7 score calls of the sessions.
    const first = sessions[0] as SmartTurnTurnDetectorSession;
    await first.score(scoreInput(1), signal);
    const preparationMs: number[] = [];
    const inferenceMs: number[] = [];
    const callMs: number[] = [];
    const delay = monitorEventLoopDelay({ resolution: EVENT_LOOP_RESOLUTION_MS });
    delay.enable();
    try {
      for (const [i, session] of sessions.entries()) {
        for (let r = 0; r < options.repeats; r += 1) {
          const started = performance.now();
          await session.score(scoreInput(i + 1), signal);
          callMs.push(performance.now() - started);
          const last = session.lastResult;
          if (last === null) {
            throw new Error("The session has no result after a score call.");
          }
          preparationMs.push(last.preparationMs);
          inferenceMs.push(last.inferenceMs);
        }
      }
    } finally {
      delay.disable();
    }
    const slow = callMs.filter((ms) => ms > SLOW_CALL_MS).length;
    const nanosPerMs = 1e6;
    const delayCount = delay.count;
    const delayMax = delayCount === 0 ? 0 : delay.max / nanosPerMs;
    const delayP99 = delayCount === 0 ? 0 : delay.percentile(99) / nanosPerMs;
    lines.push(
      "",
      "## Time",
      "",
      `1 warm-up call, then ${options.repeats} score ${options.repeats === 1 ? "call" : "calls"} of each of the ${sessions.length} sessions (n = ${callMs.length}).`,
      "The audio preparation and the inference are the times in the worker. The score call is the time of session.score on the main thread.",
      "",
      "| Stage | Median (ms) | p90 (ms) | n |",
      "|---|---:|---:|---:|",
      timeRow("Audio preparation", preparationMs),
      timeRow("Inference", inferenceMs),
      timeRow("Score call", callMs),
      "",
      `- Score calls of more than ${SLOW_CALL_MS} ms: ${slow} of ${callMs.length}.`,
      `- Event-loop delay: max ${delayMax.toFixed(1)} ms, p99 ${delayP99.toFixed(1)} ms (n = ${delayCount} samples).`,
    );
    io.stdout(`${lines.join("\n")}\n`);
    return MEASURE_EXIT_OK;
  } finally {
    for (const session of sessions) {
      await session.close();
    }
  }
}

/** The command line of the measurement. It returns the exit code. */
export async function runSmartTurnMeasureCli(argv: readonly string[], io: SmartTurnMeasureIo): Promise<number> {
  const parsed = parseArgs(argv);
  if (parsed.kind === "help") {
    io.stdout(USAGE);
    return MEASURE_EXIT_OK;
  }
  if (parsed.kind === "error") {
    io.stderr(`${parsed.message}\n${USAGE}`);
    return MEASURE_EXIT_USAGE;
  }

  const env = io.env ?? process.env;
  const { loadSmartTurnModelPath } = await import("../src/adapters/factory.js");
  const modelPath = loadSmartTurnModelPath(env);
  if (!existsSync(modelPath)) {
    io.stderr(
      `${PREFIX} the Smart Turn model file is absent: ${modelPath}\n` +
        `${PREFIX} download it from the repo root with: ${SMART_TURN_DOWNLOAD_COMMAND}\n`,
    );
    return MEASURE_EXIT_FAILED;
  }
  io.stdout(`# Smart Turn adapter measurement\n\n- Model file: ${modelPath}\n\n`);
  const host = (io.createHost ?? ((file: string) => new SmartTurnWorkerHost({ modelPath: file })))(modelPath);
  try {
    return await measure(host, { scoresOut: parsed.scoresOut, repeats: parsed.repeats }, io);
  } catch (error) {
    io.stderr(`${PREFIX} run failure: ${messageOf(error)}\n`);
    return MEASURE_EXIT_FAILED;
  } finally {
    await host.close();
  }
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const isMain =
  process.platform === "win32" ? entryPath.toLowerCase() === SCRIPT_FILE.toLowerCase() : entryPath === SCRIPT_FILE;

if (isMain) {
  process.exitCode = await runSmartTurnMeasureCli(process.argv.slice(2), {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  });
}
