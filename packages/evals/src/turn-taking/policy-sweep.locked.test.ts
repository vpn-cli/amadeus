// Locked contract test of run 20261224-0212-eot, subtask S3. The verifier wrote it from the plan.
// Do not change this file. If it is wrong, report a dispute.
import type { VadLabel } from "@amadeus/server/src/adapters/fakes/fake-vad.js";
import { scoreTurnText } from "@amadeus/server/src/pipeline/turn-text-rule.js";
import { DEFAULT_SEGMENTER_CONFIG } from "@amadeus/server/src/vad/segmenter.js";
import { DEFAULT_TURN_POLICY_CONFIG } from "@amadeus/server/src/vad/turn-policy.js";
import { describe, expect, it } from "vitest";
import { buildClipTruth } from "./manifest.js";
import {
  DEFAULT_TURN_POLICY_GRID,
  POLICY_COMPLETE_SILENCE_GRID_MS,
  POLICY_INCOMPLETE_SILENCE_GRID_MS,
  scoreEndOfTurnWithPolicy,
  sweepTurnPolicy,
  textRulePoints,
  transcriptAt,
  type TranscriptScorer,
  type TurnPolicyRow,
} from "./policy-sweep.js";
import { scoreEndOfTurn, scoreEndOfTurnDecisions, TAIL_PAD_WINDOWS, WINDOW_MS, type SliceDecisions, type TurnSlice } from "./score.js";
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

/** The clip CLIP of the plan: one turn with an 800 ms pause after "My order number is", and one short turn. */
const CLIP: ClipInput = {
  id: "pause",
  background: "room",
  durationMs: 250 * WINDOW_MS,
  truth: buildClipTruth(
    { turns: [[1, 2], [3]] },
    [label(1, 1024, 2016, "My order number is"), label(2, 2816, 3808, "1042"), label(3, 6016, 7008, "Thanks, that's all.")],
    [],
  ),
  probabilities: probabilitiesOf(
    [
      [1024, 2016],
      [2816, 3808],
      [6016, 7008],
    ],
    250,
  ),
};

const TEXT_RULE: TranscriptScorer = (transcript) => scoreTurnText(transcript).score;

function decisionsOf(policy: typeof DEFAULT_TURN_POLICY_CONFIG, scorer: TranscriptScorer | null): (readonly number[])[] {
  return scoreEndOfTurnWithPolicy(CLIP.truth, CLIP.probabilities, policy, scorer).turns.map((turn) => turn.decisionsMs);
}

function rowFor(rows: readonly TurnPolicyRow[], completeSilenceMs: number, incompleteSilenceMs: number): TurnPolicyRow | undefined {
  return rows.find(
    (row) =>
      row.detector === "text_rule" && row.completeSilenceMs === completeSilenceMs && row.incompleteSilenceMs === incompleteSilenceMs,
  );
}

describe("policy-sweep (locked): grids", () => {
  it("has the grids of the plan", () => {
    expect(POLICY_COMPLETE_SILENCE_GRID_MS).toEqual([256, 384, 448]);
    expect(POLICY_INCOMPLETE_SILENCE_GRID_MS).toEqual([768, 1024, 1536, 2048]);
    expect(DEFAULT_TURN_POLICY_GRID).toEqual({
      completeSilenceMs: [256, 384, 448],
      incompleteSilenceMs: [768, 1024, 1536, 2048],
    });
  });
});

describe("policy-sweep (locked): scoreEndOfTurnDecisions", () => {
  it("calls decisionsOf one time for each turn slice, with the windows of the slice and the tail", () => {
    const calls: { readonly length: number; readonly slice: TurnSlice }[] = [];
    const none: SliceDecisions = (windows, slice) => {
      calls.push({ length: windows.length, slice });
      return [];
    };
    const score = scoreEndOfTurnDecisions(CLIP.truth, CLIP.probabilities, none);

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.length).toBe(call.slice.endWindow - call.slice.startWindow + TAIL_PAD_WINDOWS);
    }
    expect(score.turns).toHaveLength(2);
    for (const turn of score.turns) {
      expect(turn.decisionsMs).toEqual([]);
      expect(turn.waitMs).toBeNull();
    }
    expect(score.missedEnds).toBe(2);
  });

  it("with the decisions of the segmenter, gives the result of scoreEndOfTurn", () => {
    const fixed: SliceDecisions = (_windows, slice) => (slice.turn === 1 ? [2592, 4384] : [7584]);

    expect(scoreEndOfTurnDecisions(CLIP.truth, CLIP.probabilities, fixed)).toEqual(
      scoreEndOfTurn(CLIP.truth, CLIP.probabilities, DEFAULT_SEGMENTER_CONFIG),
    );
  });
});

describe("policy-sweep (locked): scoreEndOfTurnWithPolicy", () => {
  it.each(END_SILENCE_GRID_MS.map((endSilenceMs) => [endSilenceMs]))(
    "with no score and all waits %i ms, is equal to the server segmenter",
    (endSilenceMs) => {
      const policy = {
        ...DEFAULT_TURN_POLICY_CONFIG,
        endSilenceMs,
        completeSilenceMs: endSilenceMs,
        incompleteSilenceMs: endSilenceMs,
      };
      expect(scoreEndOfTurnWithPolicy(CLIP.truth, CLIP.probabilities, policy, null)).toEqual(
        scoreEndOfTurn(CLIP.truth, CLIP.probabilities, serverConfigFor(endSilenceMs, DEFAULT_SEGMENTER_CONFIG.offsetThreshold)),
      );
    },
  );

  it("gives the decisions of the plan on CLIP", () => {
    expect(decisionsOf(DEFAULT_TURN_POLICY_CONFIG, null)).toEqual([[2592, 4384], [7584]]);
    expect(decisionsOf({ ...DEFAULT_TURN_POLICY_CONFIG, completeSilenceMs: 256, incompleteSilenceMs: 1024 }, TEXT_RULE)).toEqual([
      [4384],
      [7264],
    ]);
    expect(decisionsOf({ ...DEFAULT_TURN_POLICY_CONFIG, completeSilenceMs: 256, incompleteSilenceMs: 768 }, TEXT_RULE)).toEqual([
      [2784, 4384],
      [7264],
    ]);
  });
});

describe("policy-sweep (locked): transcriptAt and textRulePoints", () => {
  it("joins the labels of the turn that end at or before t + 100 ms", () => {
    expect(transcriptAt(CLIP.truth, 1, 1915)).toBe("");
    expect(transcriptAt(CLIP.truth, 1, 1916)).toBe("My order number is");
    expect(transcriptAt(CLIP.truth, 1, 2016)).toBe("My order number is");
    expect(transcriptAt(CLIP.truth, 1, 3808)).toBe("My order number is 1042");
    expect(transcriptAt(CLIP.truth, 2, 3808)).toBe("");
    expect(transcriptAt(CLIP.truth, 2, 7008)).toBe("Thanks, that's all.");
  });

  it("gives one point for each labeled pause and each turn end", () => {
    expect(textRulePoints([CLIP])).toEqual([
      {
        clipId: "pause",
        turn: 1,
        kind: "pause",
        beforeLabel: 1,
        afterLabel: 2,
        atMs: 2016,
        transcript: "My order number is",
        rule: "dangling_word",
        score: 0,
      },
      {
        clipId: "pause",
        turn: 1,
        kind: "turn_end",
        beforeLabel: null,
        afterLabel: null,
        atMs: 3808,
        transcript: "My order number is 1042",
        rule: "no_rule",
        score: 0.5,
      },
      {
        clipId: "pause",
        turn: 2,
        kind: "turn_end",
        beforeLabel: null,
        afterLabel: null,
        atMs: 7008,
        transcript: "Thanks, that's all.",
        rule: "terminal_punctuation",
        score: 1,
      },
    ]);
  });
});

describe("policy-sweep (locked): sweepTurnPolicy", () => {
  const rows = sweepTurnPolicy([CLIP]);

  it("gives 13 rows: the fixed wait, then the grid with completeSilenceMs in the outer loop", () => {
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
    expect(rows.slice(1).map((row) => [row.detector, row.completeSilenceMs, row.incompleteSilenceMs])).toEqual([
      ["text_rule", 256, 768],
      ["text_rule", 256, 1024],
      ["text_rule", 256, 1536],
      ["text_rule", 256, 2048],
      ["text_rule", 384, 768],
      ["text_rule", 384, 1024],
      ["text_rule", 384, 1536],
      ["text_rule", 384, 2048],
      ["text_rule", 448, 768],
      ["text_rule", 448, 1024],
      ["text_rule", 448, 1536],
      ["text_rule", 448, 2048],
    ]);
  });

  it("gives the counts and the waits of the plan", () => {
    expect(rowFor(rows, 256, 768)).toMatchObject({
      pausesCut: 1,
      turnsCut: 1,
      waitMedianMs: 416,
      waitP90Ms: 576,
      waitN: 2,
      waitMedianChangeMs: -160,
    });
    expect(rowFor(rows, 256, 1024)).toMatchObject({
      pausesCut: 0,
      turnsCut: 0,
      waitMedianMs: 416,
      waitP90Ms: 576,
      waitN: 2,
      missedEnds: 0,
    });
    expect(rowFor(rows, 384, 1024)?.waitMedianMs).toBe(480);
    expect(rowFor(rows, 448, 2048)).toMatchObject({ waitMedianMs: 512, pausesCut: 0 });
  });
});
