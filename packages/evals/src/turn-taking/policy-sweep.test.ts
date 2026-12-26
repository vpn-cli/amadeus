import type { VadLabel } from "@amadeus/server/src/adapters/fakes/fake-vad.js";
import { scoreTurnText } from "@amadeus/server/src/pipeline/turn-text-rule.js";
import { DEFAULT_SEGMENTER_CONFIG } from "@amadeus/server/src/vad/segmenter.js";
import { DEFAULT_TURN_POLICY_CONFIG, type TurnPolicyConfig } from "@amadeus/server/src/vad/turn-policy.js";
import { describe, expect, it } from "vitest";
import { detectorScoreAt, type DetectorScores } from "./detector-scores.js";
import { buildClipTruth, type BackgroundKind, type TurnTakingClipEntry } from "./manifest.js";
import {
  DEFAULT_TURN_POLICY_GRID,
  POLICY_COMPLETE_SILENCE_GRID_MS,
  POLICY_INCOMPLETE_SILENCE_GRID_MS,
  scoreEndOfTurnWithPolicy,
  scoreEndOfTurnWithScorer,
  sweepTurnPolicy,
  textRulePoints,
  transcriptAt,
  type TranscriptScorer,
  type TurnScorer,
  type TurnPolicyRow,
} from "./policy-sweep.js";
import { scoreEndOfTurn, scoreEndOfTurnDecisions, TAIL_PAD_WINDOWS, WINDOW_MS, type SliceDecisions } from "./score.js";
import { END_SILENCE_GRID_MS, serverConfigFor, type ClipInput } from "./sweep.js";

function label(index: number, startMs: number, endMs: number, text = `label_${index}`): VadLabel {
  return { index, startMs, endMs, text };
}

function probabilitiesOf(voiced: readonly (readonly [number, number])[], windowCount: number): number[] {
  return Array.from({ length: windowCount }, (_, k) => {
    const start = k * WINDOW_MS;
    return voiced.some(([from, to]) => start < to && start + WINDOW_MS > from) ? 0.9 : 0.05;
  });
}

function clip(
  id: string,
  background: BackgroundKind,
  labels: readonly VadLabel[],
  voiced: readonly (readonly [number, number])[],
  entry: Pick<TurnTakingClipEntry, "turns" | "acks"> = {},
  events: readonly VadLabel[] = [],
  windowCount = 250,
): ClipInput {
  return {
    id,
    background,
    durationMs: windowCount * WINDOW_MS,
    truth: buildClipTruth(entry, labels, events),
    probabilities: probabilitiesOf(voiced, windowCount),
  };
}

// One turn with an 800 ms pause after "My order number is", and one short turn.
const CLIP = clip(
  "pause",
  "room",
  [label(1, 1024, 2016, "My order number is"), label(2, 2816, 3808, "1042"), label(3, 6016, 7008, "Thanks, that's all.")],
  [
    [1024, 2016],
    [2816, 3808],
    [6016, 7008],
  ],
  { turns: [[1, 2], [3]] },
);

// One turn of 31 s with no silence: the segmenter ends it at its maximum length (30 s).
const LONG_CLIP = clip("long", "room", [label(1, 1024, 32_000, "A long turn.")], [[1024, 32_000]], { turns: [[1]] }, [], 1100);

// One turn with a 384 ms dip inside label 1. The transcript has no label that ended, so the text rule gives no score.
const DIP_CLIP = clip(
  "dip",
  "room",
  [label(1, 1024, 3008, "Book me a table for two.")],
  [
    [1024, 1984],
    [2368, 3008],
  ],
  { turns: [[1]] },
);

const TEXT_RULE: TranscriptScorer = (transcript) => scoreTurnText(transcript).score;

function policyWith(completeSilenceMs: number, incompleteSilenceMs: number): TurnPolicyConfig {
  return { ...DEFAULT_TURN_POLICY_CONFIG, completeSilenceMs, incompleteSilenceMs };
}

function allWaits(endSilenceMs: number): TurnPolicyConfig {
  return { ...DEFAULT_TURN_POLICY_CONFIG, endSilenceMs, completeSilenceMs: endSilenceMs, incompleteSilenceMs: endSilenceMs };
}

function decisions(input: ClipInput, policy: TurnPolicyConfig, scorer: TranscriptScorer | null): (readonly number[])[] {
  return scoreEndOfTurnWithPolicy(input.truth, input.probabilities, policy, scorer).turns.map((turn) => turn.decisionsMs);
}

function rowFor(rows: readonly TurnPolicyRow[], completeSilenceMs: number, incompleteSilenceMs: number): TurnPolicyRow | undefined {
  return rows.find(
    (row) =>
      row.detector === "text_rule" && row.completeSilenceMs === completeSilenceMs && row.incompleteSilenceMs === incompleteSilenceMs,
  );
}

describe("the policy grids", () => {
  it("has the complete waits below the fixed wait and the incomplete waits above it", () => {
    expect(POLICY_COMPLETE_SILENCE_GRID_MS).toEqual([256, 384, 448]);
    expect(POLICY_INCOMPLETE_SILENCE_GRID_MS).toEqual([768, 1024, 1536, 2048]);
    expect(DEFAULT_TURN_POLICY_GRID).toEqual({
      completeSilenceMs: POLICY_COMPLETE_SILENCE_GRID_MS,
      incompleteSilenceMs: POLICY_INCOMPLETE_SILENCE_GRID_MS,
    });
    for (const value of POLICY_COMPLETE_SILENCE_GRID_MS) {
      expect(value).toBeLessThan(DEFAULT_SEGMENTER_CONFIG.endSilenceMs);
    }
    for (const value of POLICY_INCOMPLETE_SILENCE_GRID_MS) {
      expect(value).toBeGreaterThan(DEFAULT_SEGMENTER_CONFIG.endSilenceMs);
    }
  });
});

describe("scoreEndOfTurnDecisions", () => {
  it("calls decisionsOf one time for each turn slice, with the slice windows and the zero tail", () => {
    const lengths: number[] = [];
    const tails: number[][] = [];
    const none: SliceDecisions = (windows, slice) => {
      lengths.push(windows.length - (slice.endWindow - slice.startWindow));
      tails.push(windows.slice(-TAIL_PAD_WINDOWS));
      return [];
    };
    const score = scoreEndOfTurnDecisions(CLIP.truth, CLIP.probabilities, none);

    expect(lengths).toEqual([TAIL_PAD_WINDOWS, TAIL_PAD_WINDOWS]);
    expect(tails.flat().every((p) => p === 0)).toBe(true);
    expect(score.turns.map((turn) => [turn.decisionsMs, turn.waitMs])).toEqual([
      [[], null],
      [[], null],
    ]);
    expect(score.missedEnds).toBe(2);
  });

  it("with the decisions of the segmenter, gives the result of scoreEndOfTurn", () => {
    const fixed: SliceDecisions = (_windows, slice) => (slice.turn === 1 ? [2592, 4384] : [7584]);

    expect(scoreEndOfTurnDecisions(CLIP.truth, CLIP.probabilities, fixed)).toEqual(
      scoreEndOfTurn(CLIP.truth, CLIP.probabilities, DEFAULT_SEGMENTER_CONFIG),
    );
  });

  it("counts a decision in a label as an in-label cutoff, and a decision in the pause as a cut pause", () => {
    const inLabel: SliceDecisions = (_windows, slice) => (slice.turn === 1 ? [1500, 2100, 3900] : [7100]);
    const score = scoreEndOfTurnDecisions(CLIP.truth, CLIP.probabilities, inLabel);

    expect(score.turns[0]?.falseCutoffsMs).toEqual([1500, 2100]);
    expect(score.pauses[0]?.cut).toBe(true);
    expect(score.inLabelCutoffs).toBe(1);
    expect(score.turns.map((turn) => turn.waitMs)).toEqual([92, 92]);
  });
});

describe("transcriptAt", () => {
  it.each([
    [1, 1915, ""],
    [1, 1916, "My order number is"],
    [1, 2016, "My order number is"],
    [1, 3707, "My order number is"],
    [1, 3708, "My order number is 1042"],
    [1, 3808, "My order number is 1042"],
    [2, 3808, ""],
    [2, 7008, "Thanks, that's all."],
    [3, 7008, ""],
  ])("turn %i at %i ms gives %j", (turn, atMs, expected) => {
    expect(transcriptAt(CLIP.truth, turn, atMs)).toBe(expected);
  });
});

describe("scoreEndOfTurnWithPolicy", () => {
  it.each(END_SILENCE_GRID_MS.map((endSilenceMs) => [endSilenceMs]))(
    "with no score and all waits %i ms, is equal to the server segmenter",
    (endSilenceMs) => {
      for (const input of [CLIP, DIP_CLIP]) {
        expect(scoreEndOfTurnWithPolicy(input.truth, input.probabilities, allWaits(endSilenceMs), null)).toEqual(
          scoreEndOfTurn(input.truth, input.probabilities, serverConfigFor(endSilenceMs, DEFAULT_SEGMENTER_CONFIG.offsetThreshold)),
        );
      }
    },
  );

  it("with no score, ends a turn at the maximum length as the segmenter does", () => {
    const withPolicy = scoreEndOfTurnWithPolicy(LONG_CLIP.truth, LONG_CLIP.probabilities, DEFAULT_TURN_POLICY_CONFIG, null);

    expect(withPolicy).toEqual(scoreEndOfTurn(LONG_CLIP.truth, LONG_CLIP.probabilities, DEFAULT_SEGMENTER_CONFIG));
    expect(withPolicy.turns[0]?.falseCutoffsMs).toHaveLength(1);
  });

  it("gives the decisions of the fixed wait with DEFAULT_TURN_POLICY_CONFIG, with or without the text rule", () => {
    expect(decisions(CLIP, DEFAULT_TURN_POLICY_CONFIG, null)).toEqual([[2592, 4384], [7584]]);
    expect(decisions(CLIP, DEFAULT_TURN_POLICY_CONFIG, TEXT_RULE)).toEqual([[2592, 4384], [7584]]);
  });

  it("waits longer after a dangling word, and ends sooner after terminal punctuation", () => {
    expect(decisions(CLIP, policyWith(256, 1024), TEXT_RULE)).toEqual([[4384], [7264]]);
    expect(decisions(CLIP, policyWith(256, 768), TEXT_RULE)).toEqual([[2784, 4384], [7264]]);
  });

  it("gives the scorer the transcript of the turn at the time of each window of silence in speech", () => {
    const seen = new Set<string>();
    const spy: TranscriptScorer = (transcript) => {
      seen.add(transcript);
      return null;
    };
    scoreEndOfTurnWithPolicy(CLIP.truth, CLIP.probabilities, DEFAULT_TURN_POLICY_CONFIG, spy);

    expect([...seen].sort()).toEqual(["My order number is", "My order number is 1042", "Thanks, that's all."]);
  });

  it("uses the fixed wait for a dip inside a label, because the transcript there is empty", () => {
    const short = policyWith(256, 2048);

    // The 384 ms dip is longer than the complete wait (256 ms), but it gets the fixed wait (550 ms): no cut.
    expect(decisions(DIP_CLIP, short, TEXT_RULE)).toEqual([[3008 + 256]]);
    expect(decisions(DIP_CLIP, short, null)).toEqual([[3008 + 576]]);
  });
});

describe("textRulePoints", () => {
  it("gives the pauses of each turn and then its turn end, with the text rule", () => {
    expect(textRulePoints([CLIP, DIP_CLIP]).map((point) => [point.clipId, point.turn, point.kind, point.atMs, point.rule, point.score])).toEqual([
      ["pause", 1, "pause", 2016, "dangling_word", 0],
      ["pause", 1, "turn_end", 3808, "no_rule", 0.5],
      ["pause", 2, "turn_end", 7008, "terminal_punctuation", 1],
      ["dip", 1, "turn_end", 3008, "terminal_punctuation", 1],
    ]);
  });

  it("gives the labels of the pause, and null for a turn end", () => {
    const [pause, turnEnd] = textRulePoints([CLIP]);

    expect(pause).toMatchObject({ beforeLabel: 1, afterLabel: 2, transcript: "My order number is" });
    expect(turnEnd).toMatchObject({ beforeLabel: null, afterLabel: null, transcript: "My order number is 1042" });
  });

  it("gives no point for no clip", () => {
    expect(textRulePoints([])).toEqual([]);
  });
});

describe("sweepTurnPolicy", () => {
  const rows = sweepTurnPolicy([CLIP]);

  it("gives the fixed wait as row 0, then the grid with completeSilenceMs in the outer loop", () => {
    expect(rows).toHaveLength(13);
    expect(rows[0]).toMatchObject({
      detector: "none",
      endSilenceMs: 550,
      completeSilenceMs: 550,
      incompleteSilenceMs: 550,
      pausesCut: 1,
      pauses: 1,
      turnsCut: 1,
      turns: 2,
      inLabelCutoffs: 0,
      waitMedianMs: 576,
      waitP90Ms: 576,
      waitN: 2,
      waitMedianChangeMs: 0,
      missedEnds: 0,
    });
    expect(rows[0]?.pauseOutcomes).toEqual([
      { clipId: "pause", turn: 1, beforeLabel: 1, afterLabel: 2, lengthMs: 800, cut: true },
    ]);
    expect(rows.slice(1, 6).map((row) => [row.detector, row.completeSilenceMs, row.incompleteSilenceMs])).toEqual([
      ["text_rule", 256, 768],
      ["text_rule", 256, 1024],
      ["text_rule", 256, 1536],
      ["text_rule", 256, 2048],
      ["text_rule", 384, 768],
    ]);
    expect(rows.every((row) => row.endSilenceMs === 550)).toBe(true);
  });

  it("gives the counts and the waits of each config, with the median change against row 0", () => {
    expect(rowFor(rows, 256, 768)).toMatchObject({
      pausesCut: 1,
      turnsCut: 1,
      waitMedianMs: 416,
      waitP90Ms: 576,
      waitN: 2,
      waitMedianChangeMs: -160,
    });
    expect(rowFor(rows, 256, 1024)).toMatchObject({ pausesCut: 0, turnsCut: 0, waitMedianMs: 416, missedEnds: 0 });
    expect(rowFor(rows, 384, 1024)).toMatchObject({ waitMedianMs: 480, waitMedianChangeMs: -96 });
    expect(rowFor(rows, 448, 2048)).toMatchObject({ waitMedianMs: 512, pausesCut: 0 });
  });

  it("adds the counts of all clips", () => {
    const [row0] = sweepTurnPolicy([CLIP, DIP_CLIP]);

    expect(row0).toMatchObject({ pauses: 1, turns: 3, waitN: 3, missedEnds: 0 });
    expect(row0?.pauseOutcomes.map((pause) => pause.clipId)).toEqual(["pause"]);
  });

  it("uses the grid that it gets, and gives null for the median change with no wait", () => {
    const small = sweepTurnPolicy([CLIP], { completeSilenceMs: [320], incompleteSilenceMs: [896] });

    expect(small.map((row) => [row.detector, row.completeSilenceMs, row.incompleteSilenceMs])).toEqual([
      ["none", 550, 550],
      ["text_rule", 320, 896],
    ]);
    expect(sweepTurnPolicy([])[0]).toMatchObject({ turns: 0, waitMedianMs: null, waitN: 0, waitMedianChangeMs: null });
  });
});

// ---- Detector scores (locked tests of subtask S4, run 20261224-1855-smturn; the verifier wrote them before the code) ----

/** Detector scores for CLIP: the pause of turn 1 at 2016 ms, the end of turn 1 at 3808 ms and the end of turn 2 at 7008 ms. */
function clipScores(detector: string, pause: number | null, endOfTurn1: number | null, endOfTurn2: number | null): DetectorScores {
  return {
    detector,
    points: [
      { clipId: "pause", turn: 1, kind: "pause", atMs: 2016, score: pause },
      { clipId: "pause", turn: 1, kind: "turn_end", atMs: 3808, score: endOfTurn1 },
      { clipId: "pause", turn: 2, kind: "turn_end", atMs: 7008, score: endOfTurn2 },
    ],
  };
}

const HAND_SCORES = clipScores("hand", 0.1, 0.9, null);

function scorerOf(scores: DetectorScores, clipId = "pause"): TurnScorer {
  return (turn, atMs) => detectorScoreAt(scores, clipId, turn, atMs);
}

function detectorDecisions(policy: TurnPolicyConfig, scores: DetectorScores): (readonly number[])[] {
  return scoreEndOfTurnWithScorer(CLIP.truth, CLIP.probabilities, policy, scorerOf(scores)).turns.map((turn) => turn.decisionsMs);
}

function detectorRow(
  rows: readonly TurnPolicyRow[],
  detector: string,
  completeSilenceMs: number,
  incompleteSilenceMs: number,
): TurnPolicyRow | undefined {
  return rows.find(
    (row) => row.detector === detector && row.completeSilenceMs === completeSilenceMs && row.incompleteSilenceMs === incompleteSilenceMs,
  );
}

/** A row with no detector name, to compare the other fields. */
function withoutDetector(row: TurnPolicyRow): TurnPolicyRow {
  return { ...row, detector: "" };
}

describe("sweepTurnPolicy with detector scores", () => {
  it("with the text rule scores as detector scores, gives the text rule rows", () => {
    expect(textRulePoints([CLIP]).map((point) => [point.kind, point.atMs, point.score])).toEqual([
      ["pause", 2016, 0],
      ["turn_end", 3808, 0.5],
      ["turn_end", 7008, 1],
    ]);
    const rows = sweepTurnPolicy([CLIP], undefined, clipScores("copy", 0, 0.5, 1));

    expect(rows).toHaveLength(25);
    expect(rows.slice(13).every((row) => row.detector === "copy")).toBe(true);
    expect(rows.slice(13).map(withoutDetector)).toEqual(rows.slice(1, 13).map(withoutDetector));
  });

  it("adds 12 detector rows after the text rule rows", () => {
    const rows = sweepTurnPolicy([CLIP], DEFAULT_TURN_POLICY_GRID, HAND_SCORES);
    const grid = POLICY_COMPLETE_SILENCE_GRID_MS.flatMap((completeSilenceMs) =>
      POLICY_INCOMPLETE_SILENCE_GRID_MS.map((incompleteSilenceMs) => [completeSilenceMs, incompleteSilenceMs]),
    );

    expect(rows).toHaveLength(25);
    expect(rows.slice(0, 13)).toEqual(sweepTurnPolicy([CLIP]));
    expect(rows.slice(13).map((row) => [row.detector, row.completeSilenceMs, row.incompleteSilenceMs])).toEqual(
      grid.map(([completeSilenceMs, incompleteSilenceMs]) => ["hand", completeSilenceMs, incompleteSilenceMs]),
    );
    expect(rows.every((row) => row.endSilenceMs === 550)).toBe(true);
    expect(rows[0]?.waitMedianMs).toBe(576);
    for (const row of rows) {
      expect(row.waitMedianChangeMs).toBe(row.waitMedianMs === null ? null : row.waitMedianMs - 576);
    }

    const small = sweepTurnPolicy([CLIP], { completeSilenceMs: [320], incompleteSilenceMs: [896] }, HAND_SCORES);
    expect(small.map((row) => [row.detector, row.completeSilenceMs, row.incompleteSilenceMs])).toEqual([
      ["none", 550, 550],
      ["text_rule", 320, 896],
      ["hand", 320, 896],
    ]);
  });

  it("gives the decisions and the rows of hand-made scores", () => {
    expect(detectorDecisions(policyWith(256, 1024), HAND_SCORES)).toEqual([[4064], [7584]]);
    expect(detectorDecisions(policyWith(256, 768), HAND_SCORES)).toEqual([[2784, 4064], [7584]]);

    const rows = sweepTurnPolicy([CLIP], undefined, HAND_SCORES);
    expect(detectorRow(rows, "hand", 256, 768)).toMatchObject({
      pausesCut: 1,
      turnsCut: 1,
      waitMedianMs: 416,
      waitP90Ms: 576,
      waitN: 2,
      waitMedianChangeMs: -160,
    });
    expect(detectorRow(rows, "hand", 256, 1024)).toMatchObject({
      pausesCut: 0,
      turnsCut: 0,
      waitMedianMs: 416,
      waitP90Ms: 576,
      waitN: 2,
      missedEnds: 0,
    });
    expect(detectorRow(rows, "hand", 448, 2048)).toMatchObject({ pausesCut: 0, waitMedianMs: 512 });

    // A high score at the pause and a low score at the end of turn 1.
    const late = clipScores("late", 0.9, 0.2, 0.9);
    expect(detectorDecisions(policyWith(256, 1024), late)).toEqual([[2272, 4832], [7264]]);
    expect(detectorRow(sweepTurnPolicy([CLIP], undefined, late), "late", 256, 1024)).toMatchObject({
      pausesCut: 1,
      turnsCut: 1,
      waitMedianMs: 640,
      waitP90Ms: 1024,
      waitMedianChangeMs: 64,
    });

    // The scores of a different clip give no score: the fixed wait.
    expect(scoreEndOfTurnWithScorer(CLIP.truth, CLIP.probabilities, policyWith(256, 1024), scorerOf(HAND_SCORES, "other"))).toEqual(
      scoreEndOfTurnWithPolicy(CLIP.truth, CLIP.probabilities, policyWith(256, 1024), null),
    );
  });

  it("gives the same rows as before with no detector scores", () => {
    const before = sweepTurnPolicy([CLIP, DIP_CLIP]);

    expect(before).toHaveLength(13);
    expect(before.map((row) => row.detector)).toEqual(["none", ...POLICY_COMPLETE_SILENCE_GRID_MS.flatMap(() => POLICY_INCOMPLETE_SILENCE_GRID_MS.map(() => "text_rule"))]);
    expect(sweepTurnPolicy([CLIP, DIP_CLIP], undefined, null)).toEqual(before);
    expect(sweepTurnPolicy([CLIP, DIP_CLIP], DEFAULT_TURN_POLICY_GRID, null)).toEqual(before);

    for (const input of [CLIP, DIP_CLIP, LONG_CLIP]) {
      for (const policy of [DEFAULT_TURN_POLICY_CONFIG, policyWith(256, 768), policyWith(448, 2048)]) {
        const textRuleScorer: TurnScorer = (turn, atMs) => TEXT_RULE(transcriptAt(input.truth, turn, atMs));
        expect(scoreEndOfTurnWithScorer(input.truth, input.probabilities, policy, textRuleScorer)).toEqual(
          scoreEndOfTurnWithPolicy(input.truth, input.probabilities, policy, TEXT_RULE),
        );
        expect(scoreEndOfTurnWithScorer(input.truth, input.probabilities, policy, null)).toEqual(
          scoreEndOfTurnWithPolicy(input.truth, input.probabilities, policy, null),
        );
      }
    }
  });
});
