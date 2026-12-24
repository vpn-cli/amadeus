import { z } from "zod";
import { formatIssuePath } from "../scenario.js";
import { LABEL_TOLERANCE_MS } from "./score.js";

// The scores of an external end-of-turn detector (for example the Smart Turn spike) at the labeled
// pauses and the turn ends of the turn-taking set. This module is pure: it reads JSON text, not files.
// The policy sweep (./policy-sweep.ts) adds the detector to its rows. No production value is selected here.

/** The version of the scores format. A file with another version is rejected. */
export const DETECTOR_SCORES_VERSION = 1;

/** The detector names of the policy sweep rows that a scores file cannot use. */
export const RESERVED_DETECTOR_NAMES: readonly string[] = ["none", "text_rule"];

/** One labeled pause or one turn end of the set. `atMs` is `pause.startMs` or `turn.endMs`. */
export interface ExpectedScorePoint {
  readonly clipId: string;
  readonly turn: number;
  readonly kind: "pause" | "turn_end";
  readonly atMs: number;
}

/** The detector score at one point, from 0 to 1. `null` means no score. */
export interface DetectorScorePoint extends ExpectedScorePoint {
  readonly score: number | null;
}

export interface DetectorScores {
  readonly detector: string;
  readonly points: readonly DetectorScorePoint[];
}

/** Thrown when a scores file is not valid. `problems` has one line for each problem. */
export class DetectorScoresError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Detector scores problems (${problems.length}):\n${problems.map((problem) => `- ${problem}`).join("\n")}`);
    this.name = "DetectorScoresError";
    this.problems = problems;
  }
}

const DETECTOR_NAME = /^[a-z][a-z0-9_]{0,39}$/;

// Unknown keys are permitted and ignored (zod strips them). Do not use .strict().
const DetectorScorePointSchema = z.object({
  clipId: z.string().min(1),
  turn: z.number().int().min(1),
  kind: z.enum(["pause", "turn_end"]),
  atMs: z.number().int().min(0),
  score: z.number().min(0).max(1).nullable(),
});

const DetectorScoresSchema = z.object({
  version: z.literal(DETECTOR_SCORES_VERSION),
  detector: z
    .string()
    .regex(DETECTOR_NAME, { message: "Must match ^[a-z][a-z0-9_]{0,39}$" })
    .refine((name) => !RESERVED_DETECTOR_NAMES.includes(name), {
      message: `Must not be one of: ${RESERVED_DETECTOR_NAMES.join(", ")}`,
    }),
  points: z.array(DetectorScorePointSchema),
});

/** Reads a scores file from its JSON text. Throws `DetectorScoresError` with all problems. */
export function parseDetectorScores(jsonText: string): DetectorScores {
  let json: unknown;
  try {
    json = JSON.parse(jsonText);
  } catch (err) {
    throw new DetectorScoresError([`not valid JSON (${err instanceof Error ? err.message : String(err)})`]);
  }
  const parsed = DetectorScoresSchema.safeParse(json);
  if (!parsed.success) {
    throw new DetectorScoresError(parsed.error.issues.map((issue) => `${formatIssuePath(issue.path)}: ${issue.message}`));
  }
  return {
    detector: parsed.data.detector,
    points: parsed.data.points.map(({ clipId, turn, kind, atMs, score }) => ({ clipId, turn, kind, atMs, score })),
  };
}

function pointKey(point: ExpectedScorePoint): string {
  return JSON.stringify([point.clipId, point.turn, point.kind, point.atMs]);
}

function pointText(point: ExpectedScorePoint): string {
  return `${point.clipId} turn ${point.turn} ${point.kind} at ${point.atMs} ms`;
}

/**
 * Compares the points of a scores file with the points of the set. Gives, in this sequence: each file
 * point that is in the file two times or that is not a point of the set (in file sequence), then each
 * point of the set with no score (in the sequence of `expected`). No problem gives [].
 */
export function detectorScoreProblems(scores: DetectorScores, expected: readonly ExpectedScorePoint[]): string[] {
  const expectedKeys = new Set(expected.map(pointKey));
  const fileKeys = new Set<string>();
  const problems: string[] = [];

  scores.points.forEach((point, i) => {
    const key = pointKey(point);
    if (fileKeys.has(key)) {
      problems.push(`points[${i}]: ${pointText(point)} is in the file two times`);
    } else if (!expectedKeys.has(key)) {
      problems.push(`points[${i}]: ${pointText(point)} is not a point of the set`);
    }
    fileKeys.add(key);
  });
  for (const point of expected) {
    if (!fileKeys.has(pointKey(point))) {
      problems.push(`no score for ${pointText(point)}`);
    }
  }
  return problems;
}

/**
 * The detector score of turn `turn` of clip `clipId` at the clip time `atMs`: the score of the point
 * of that clip and turn with the largest `atMs` that is not more than `atMs + 100`. No such point gives `null`.
 */
export function detectorScoreAt(scores: DetectorScores, clipId: string, turn: number, atMs: number): number | null {
  let best: DetectorScorePoint | null = null;
  for (const point of scores.points) {
    if (point.clipId !== clipId || point.turn !== turn || point.atMs > atMs + LABEL_TOLERANCE_MS) {
      continue;
    }
    if (best === null || point.atMs > best.atMs) {
      best = point;
    }
  }
  return best === null ? null : best.score;
}
