import { scoreTurnText, type TurnTextRule } from "@amadeus/server/src/pipeline/turn-text-rule.js";
import { DEFAULT_SEGMENTER_CONFIG, VadHysteresisSegmenter } from "@amadeus/server/src/vad/segmenter.js";
import { decideEndOfTurn, DEFAULT_TURN_POLICY_CONFIG, type TurnPolicyConfig } from "@amadeus/server/src/vad/turn-policy.js";
import { detectorScoreAt, type DetectorScores } from "./detector-scores.js";
import type { ClipTruth } from "./manifest.js";
import { LABEL_TOLERANCE_MS, scoreEndOfTurnDecisions, WINDOW_MS, type EndOfTurnScore, type TurnSlice } from "./score.js";
import { median, percentileNearestRank } from "./stats.js";
import type { ClipInput, PauseOutcome } from "./sweep.js";

// The policy sweep of the turn-taking eval. The end-of-turn policy (apps/server/src/vad/turn-policy.ts)
// gets a score from the text rule (apps/server/src/pipeline/turn-text-rule.ts). The transcript is the
// text of the labels of the turn that ended before that time: the label text replaces the partial
// transcript of a live STT. No production value is selected here.

/** Gives the probability, from 0 to 1, that the transcript is a complete turn. `null` means no score. */
export type TranscriptScorer = (transcript: string) => number | null;

/**
 * Gives the probability, from 0 to 1, that turn `turn` (1-based) is complete at the clip time `atMs`.
 * `null` means no score.
 */
export type TurnScorer = (turn: number, atMs: number) => number | null;

/** The `completeSilenceMs` values of the policy sweep. Each is less than the fixed wait (550 ms). */
export const POLICY_COMPLETE_SILENCE_GRID_MS: readonly number[] = [256, 384, 448];
/** The `incompleteSilenceMs` values of the policy sweep. Each is more than the fixed wait (550 ms). */
export const POLICY_INCOMPLETE_SILENCE_GRID_MS: readonly number[] = [768, 1024, 1536, 2048];

export interface TurnPolicyGrid {
  readonly completeSilenceMs: readonly number[];
  readonly incompleteSilenceMs: readonly number[];
}

export const DEFAULT_TURN_POLICY_GRID: TurnPolicyGrid = {
  completeSilenceMs: POLICY_COMPLETE_SILENCE_GRID_MS,
  incompleteSilenceMs: POLICY_INCOMPLETE_SILENCE_GRID_MS,
};

/** The end silence of the segmenter in the policy run: 24 h, so the segmenter never stops a turn for silence. */
const NO_SILENCE_END_MS = 86_400_000;

/** The percentile of the p90 columns. */
const P90 = 90;

/**
 * The transcript of turn `turn` (1-based) at the clip time `atMs`: the text of each label of the turn
 * with `endMs <= atMs + 100`, in the sequence of the labels, joined with one space. No such label gives "".
 */
export function transcriptAt(truth: ClipTruth, turn: number, atMs: number): string {
  const labels = truth.turns[turn - 1]?.labels ?? [];
  return labels
    .flatMap((index) => {
      const label = truth.labels[index - 1];
      return label !== undefined && label.endMs <= atMs + LABEL_TOLERANCE_MS ? [label.text] : [];
    })
    .join(" ");
}

/** The decisions of one slice under the policy. See `scoreEndOfTurnWithScorer`. */
function policyDecisions(
  windows: readonly number[],
  slice: TurnSlice,
  policy: TurnPolicyConfig,
  scorer: TurnScorer | null,
): number[] {
  const { offsetThreshold } = DEFAULT_SEGMENTER_CONFIG;
  const segmenter = new VadHysteresisSegmenter({ ...DEFAULT_SEGMENTER_CONFIG, endSilenceMs: NO_SILENCE_END_MS });
  const decisions: number[] = [];
  let lastVoicedEndMs = 0;

  windows.forEach((probability, k) => {
    const windowEndMs = WINDOW_MS * (k + 1);
    const events = segmenter.push(probability);
    let ended = false;
    for (const event of events) {
      if (event.type === "speech_start") {
        lastVoicedEndMs = windowEndMs;
      } else if (event.reason === "max_duration") {
        decisions.push(event.decidedAtMs + slice.offsetMs);
        ended = true;
      }
    }
    if (ended || segmenter.state !== "speaking") {
      return;
    }
    if (probability >= offsetThreshold) {
      lastVoicedEndMs = windowEndMs;
      return;
    }
    const silenceMs = windowEndMs - lastVoicedEndMs;
    const atMs = slice.offsetMs + windowEndMs;
    const score = scorer === null ? null : scorer(slice.turn, atMs);
    if (decideEndOfTurn(silenceMs, score, policy) === "end") {
      decisions.push(atMs);
      segmenter.flush();
    }
  });
  return decisions;
}

/**
 * Scores the end of turn under the policy, with the rules of `scoreEndOfTurnDecisions`.
 *
 * In each slice, a segmenter (the default config, with no end for silence) finds the speech. At each
 * window of silence in speech, the policy gets the silence since the last voiced window and the score
 * of the scorer for the turn of the slice at that clip time. An "end" is a decision, and the segmenter
 * goes back to idle. A `max_duration` end of the segmenter is also a decision. With a `null` scorer
 * and all three waits equal to E, the result is equal to `scoreEndOfTurn` with `endSilenceMs` E.
 */
export function scoreEndOfTurnWithScorer(
  truth: ClipTruth,
  probabilities: readonly number[],
  policy: TurnPolicyConfig,
  scorer: TurnScorer | null,
): EndOfTurnScore {
  return scoreEndOfTurnDecisions(truth, probabilities, (windows, slice) => policyDecisions(windows, slice, policy, scorer));
}

/**
 * Scores the end of turn under the policy, with the score of the transcript (`transcriptAt`) at the
 * time of each window of silence in speech. See `scoreEndOfTurnWithScorer`.
 */
export function scoreEndOfTurnWithPolicy(
  truth: ClipTruth,
  probabilities: readonly number[],
  policy: TurnPolicyConfig,
  scorer: TranscriptScorer | null,
): EndOfTurnScore {
  const turnScorer: TurnScorer | null = scorer === null ? null : (turn, atMs) => scorer(transcriptAt(truth, turn, atMs));
  return scoreEndOfTurnWithScorer(truth, probabilities, policy, turnScorer);
}

/** The text rule at one labeled pause or at one turn end. */
export interface TextRulePoint {
  readonly clipId: string;
  readonly turn: number;
  readonly kind: "pause" | "turn_end";
  /** The label before the pause. `null` for a turn end. */
  readonly beforeLabel: number | null;
  /** The label after the pause. `null` for a turn end. */
  readonly afterLabel: number | null;
  /** `pause.startMs` for a pause. `turn.endMs` for a turn end. */
  readonly atMs: number;
  readonly transcript: string;
  readonly rule: TurnTextRule;
  readonly score: number | null;
}

function textRulePoint(
  clipId: string,
  truth: ClipTruth,
  turn: number,
  kind: TextRulePoint["kind"],
  beforeLabel: number | null,
  afterLabel: number | null,
  atMs: number,
): TextRulePoint {
  const transcript = transcriptAt(truth, turn, atMs);
  const { rule, score } = scoreTurnText(transcript);
  return { clipId, turn, kind, beforeLabel, afterLabel, atMs, transcript, rule, score };
}

/** Gives the text rule at each labeled pause and each turn end: the clips, then the turns, then the pauses and the turn end. */
export function textRulePoints(clips: readonly ClipInput[]): TextRulePoint[] {
  return clips.flatMap((clip) =>
    clip.truth.turns.flatMap((turn) => [
      ...clip.truth.pauses
        .filter((pause) => pause.turn === turn.index)
        .map((pause) =>
          textRulePoint(clip.id, clip.truth, turn.index, "pause", pause.beforeLabel, pause.afterLabel, pause.startMs),
        ),
      textRulePoint(clip.id, clip.truth, turn.index, "turn_end", null, null, turn.endMs),
    ]),
  );
}

/** One policy config of the policy sweep, with the results of all clips. */
export interface TurnPolicyRow {
  /** `none` (the fixed wait), `text_rule`, or the detector name of the detector scores. */
  readonly detector: string;
  readonly endSilenceMs: number;
  readonly completeSilenceMs: number;
  readonly incompleteSilenceMs: number;
  readonly pausesCut: number;
  readonly pauses: number;
  /** The turns with a minimum of one false cutoff. */
  readonly turnsCut: number;
  readonly turns: number;
  readonly inLabelCutoffs: number;
  readonly waitMedianMs: number | null;
  readonly waitP90Ms: number | null;
  readonly waitN: number;
  /** The wait median minus the wait median of row 0 (the fixed wait). */
  readonly waitMedianChangeMs: number | null;
  readonly missedEnds: number;
  readonly pauseOutcomes: readonly PauseOutcome[];
}

/** Gives the scorer of one clip. `null` means no score. */
type ClipScorer = (clip: ClipInput) => TurnScorer | null;

function policyRow(
  clips: readonly ClipInput[],
  detector: string,
  policy: TurnPolicyConfig,
  scorerOf: ClipScorer,
): TurnPolicyRow {
  const waits: number[] = [];
  const pauseOutcomes: PauseOutcome[] = [];
  let turns = 0;
  let turnsCut = 0;
  let inLabelCutoffs = 0;
  let missedEnds = 0;

  for (const clip of clips) {
    const score = scoreEndOfTurnWithScorer(clip.truth, clip.probabilities, policy, scorerOf(clip));
    for (const turn of score.turns) {
      turns += 1;
      if (turn.falseCutoffsMs.length > 0) {
        turnsCut += 1;
      }
      if (turn.waitMs !== null) {
        waits.push(turn.waitMs);
      }
    }
    for (const pause of score.pauses) {
      pauseOutcomes.push({
        clipId: clip.id,
        turn: pause.turn,
        beforeLabel: pause.beforeLabel,
        afterLabel: pause.afterLabel,
        lengthMs: pause.lengthMs,
        cut: pause.cut,
      });
    }
    inLabelCutoffs += score.inLabelCutoffs;
    missedEnds += score.missedEnds;
  }

  return {
    detector,
    endSilenceMs: policy.endSilenceMs,
    completeSilenceMs: policy.completeSilenceMs,
    incompleteSilenceMs: policy.incompleteSilenceMs,
    pausesCut: pauseOutcomes.filter((pause) => pause.cut).length,
    pauses: pauseOutcomes.length,
    turnsCut,
    turns,
    inLabelCutoffs,
    waitMedianMs: median(waits),
    waitP90Ms: percentileNearestRank(waits, P90),
    waitN: waits.length,
    waitMedianChangeMs: null,
    missedEnds,
    pauseOutcomes,
  };
}

/**
 * Runs the policy on all clips for each config. Row 0 is the fixed wait (no detector,
 * `DEFAULT_TURN_POLICY_CONFIG`). Then one row with the text rule for each `completeSilenceMs`
 * (outer loop) and each `incompleteSilenceMs` (inner loop) of the grid. With detector scores, then
 * one row with the detector for each config of the grid, in the same sequence.
 */
export function sweepTurnPolicy(
  clips: readonly ClipInput[],
  grid: TurnPolicyGrid = DEFAULT_TURN_POLICY_GRID,
  detectorScores: DetectorScores | null = null,
): TurnPolicyRow[] {
  const textRule: ClipScorer = (clip) => (turn, atMs) => scoreTurnText(transcriptAt(clip.truth, turn, atMs)).score;
  const gridRows = (detector: string, scorerOf: ClipScorer): TurnPolicyRow[] =>
    grid.completeSilenceMs.flatMap((completeSilenceMs) =>
      grid.incompleteSilenceMs.map((incompleteSilenceMs) =>
        policyRow(clips, detector, { ...DEFAULT_TURN_POLICY_CONFIG, completeSilenceMs, incompleteSilenceMs }, scorerOf),
      ),
    );
  const detectorRows =
    detectorScores === null
      ? []
      : gridRows(detectorScores.detector, (clip) => (turn, atMs) => detectorScoreAt(detectorScores, clip.id, turn, atMs));
  const rows = [
    policyRow(clips, "none", DEFAULT_TURN_POLICY_CONFIG, () => null),
    ...gridRows("text_rule", textRule),
    ...detectorRows,
  ];
  const baseline = rows[0]?.waitMedianMs ?? null;
  return rows.map((row) => ({
    ...row,
    waitMedianChangeMs: baseline === null || row.waitMedianMs === null ? null : row.waitMedianMs - baseline,
  }));
}
