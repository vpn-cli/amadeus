import type { VadLabel } from "@amadeus/server/src/adapters/fakes/fake-vad.js";
import { describe, expect, it } from "vitest";
import { buildClipTruth, type ClipTruth, type TurnTakingClipEntry } from "./manifest.js";
import {
  classifySpan,
  LABEL_TOLERANCE_MS,
  scoreBargeIn,
  scoreEndOfTurn,
  serverFalseOnsets,
  TAIL_PAD_MS,
  TAIL_PAD_WINDOWS,
  turnSlices,
  WINDOW_MS,
} from "./score.js";

const VOICED = 0.9;
const QUIET = 0.05;

function label(index: number, startMs: number, endMs: number, text = `label_${index}`): VadLabel {
  return { index, startMs, endMs, text };
}

function truthOf(
  labels: readonly VadLabel[],
  entry: Pick<TurnTakingClipEntry, "turns" | "acks"> = {},
  events: readonly VadLabel[] = [],
): ClipTruth {
  return buildClipTruth(entry, labels, events);
}

/** Window k is VOICED if `[32k, 32k + 32)` overlaps a voiced span, else QUIET. */
function probabilitiesOf(voiced: readonly (readonly [number, number])[], windowCount: number): number[] {
  return Array.from({ length: windowCount }, (_, k) => {
    const start = k * WINDOW_MS;
    const end = start + WINDOW_MS;
    return voiced.some(([from, to]) => start < to && end > from) ? VOICED : QUIET;
  });
}

describe("constants", () => {
  it("has 94 tail windows (3008 ms) and a label tolerance of 100 ms", () => {
    expect(TAIL_PAD_WINDOWS).toBe(94);
    expect(TAIL_PAD_MS).toBe(3008);
    expect(LABEL_TOLERANCE_MS).toBe(100);
  });
});

describe("turnSlices", () => {
  it("cuts at the midpoints between turns, with window limits floor(ms / 32)", () => {
    const truth = truthOf([label(1, 1000, 2000), label(2, 5000, 6000), label(3, 9000, 9500)]);

    expect(turnSlices(truth, 320)).toEqual([
      { turn: 1, startWindow: 0, endWindow: 109, offsetMs: 0 },
      { turn: 2, startWindow: 109, endWindow: 234, offsetMs: 3488 },
      { turn: 3, startWindow: 234, endWindow: 320, offsetMs: 7488 },
    ]);
  });

  it("gives no slice for a clip with no turn", () => {
    expect(turnSlices(truthOf([]), 100)).toEqual([]);
  });
});

describe("scoreEndOfTurn", () => {
  // Label 1 covers windows 32 to 62 (1024 to 2016 ms). Label 2 covers windows 88 to 118 (2816 to 3808 ms).
  const pauseTruth = truthOf([label(1, 1024, 2016), label(2, 2816, 3808)], { turns: [[1, 2]] });
  const pauseProbabilities = probabilitiesOf(
    [
      [1024, 2016],
      [2816, 3808],
    ],
    150,
  );

  it("cuts an 800 ms pause at endSilenceMs 550, and gives the wait after the turn end", () => {
    const score = scoreEndOfTurn(pauseTruth, pauseProbabilities, { endSilenceMs: 550 });

    expect(score.pauses).toEqual([
      { turn: 1, beforeLabel: 1, afterLabel: 2, startMs: 2016, endMs: 2816, lengthMs: 800, cut: true },
    ]);
    expect(score.turns[0]?.falseCutoffsMs).toEqual([2016 + 576]);
    expect(score.turns[0]?.waitMs).toBe(576);
    expect(score.inLabelCutoffs).toBe(0);
    expect(score.missedEnds).toBe(0);
  });

  it("does not cut an 800 ms pause at endSilenceMs 1024", () => {
    const score = scoreEndOfTurn(pauseTruth, pauseProbabilities, { endSilenceMs: 1024 });

    expect(score.pauses[0]?.cut).toBe(false);
    expect(score.turns[0]?.falseCutoffsMs).toEqual([]);
    expect(score.turns[0]?.waitMs).toBe(1024);
  });

  it("counts a decision at E - 96 as the end of the turn, and a decision at E - 128 as a false cutoff", () => {
    // Voiced windows 32 to 62 end at 2016 ms, so the decision at endSilenceMs 550 is at 2592 ms.
    const probabilities = probabilitiesOf([[1024, 2016]], 150);

    const early = scoreEndOfTurn(truthOf([label(1, 1024, 2592 + 96)]), probabilities, { endSilenceMs: 550 });
    expect(early.turns[0]?.falseCutoffsMs).toEqual([]);
    expect(early.turns[0]?.waitMs).toBe(-96);

    const late = scoreEndOfTurn(truthOf([label(1, 1024, 2592 + 128)]), probabilities, { endSilenceMs: 550 });
    expect(late.turns[0]?.falseCutoffsMs).toEqual([2592]);
    expect(late.turns[0]?.waitMs).toBeNull();
    expect(late.inLabelCutoffs).toBe(1);
    expect(late.missedEnds).toBe(1);
  });

  it("gives a cutoff inside a label as an in-label cutoff, and a cutoff in the pause as a cut pause", () => {
    const truth = truthOf([label(1, 1024, 4000), label(2, 4800, 5800)], { turns: [[1, 2]] });
    const probabilities = probabilitiesOf(
      [
        [1024, 2016],
        [2816, 4000],
        [4800, 5800],
      ],
      250,
    );

    const score = scoreEndOfTurn(truth, probabilities, { endSilenceMs: 550 });

    expect(score.turns[0]?.falseCutoffsMs).toEqual([2592, 4000 + 576]);
    expect(score.pauses[0]?.cut).toBe(true);
    expect(score.inLabelCutoffs).toBe(1);
  });

  it("gives a missed end when the turn never passes the onset rule", () => {
    const score = scoreEndOfTurn(truthOf([label(1, 1000, 2000)]), probabilitiesOf([], 100));

    expect(score.turns[0]).toMatchObject({ decisionsMs: [], falseCutoffsMs: [], waitMs: null });
    expect(score.missedEnds).toBe(1);
  });

  it("adds 94 zero windows, so a turn at the end of the clip still gets a decision", () => {
    const score = scoreEndOfTurn(truthOf([label(1, 1024, 3200)]), probabilitiesOf([[1024, 3200]], 100), {
      endSilenceMs: 2048,
    });

    expect(score.turns[0]?.decisionsMs).toEqual([3200 + 2048]);
    expect(score.turns[0]?.waitMs).toBe(2048);
  });

  it("adds the slice start to the decision times of the second turn", () => {
    const truth = truthOf([label(1, 1024, 2016), label(2, 5024, 6016)]);
    const probabilities = probabilitiesOf(
      [
        [1024, 2016],
        [5024, 6016],
      ],
      250,
    );

    const score = scoreEndOfTurn(truth, probabilities, { endSilenceMs: 550 });

    expect(score.turns.map((turn) => turn.decisionsMs)).toEqual([[2592], [6592]]);
    expect(score.turns.map((turn) => turn.waitMs)).toEqual([576, 576]);
  });

  it("ignores a decision before the turn start", () => {
    // A noise burst at 300 to 700 ms in the slice of the turn, then the turn.
    const truth = truthOf([label(1, 2016, 3008)]);
    const probabilities = probabilitiesOf(
      [
        [288, 704],
        [2016, 3008],
      ],
      150,
    );

    const score = scoreEndOfTurn(truth, probabilities, { endSilenceMs: 550 });

    expect(score.turns[0]?.decisionsMs).toEqual([704 + 576, 3008 + 576]);
    expect(score.turns[0]?.falseCutoffsMs).toEqual([]);
    expect(score.turns[0]?.waitMs).toBe(576);
  });
});

describe("serverFalseOnsets", () => {
  it("gives each onset that touches no turn label (±100 ms)", () => {
    const truth = truthOf([label(1, 1024, 2016)]);
    const probabilities = probabilitiesOf(
      [
        [1120, 2016],
        [4000, 4800],
      ],
      200,
    );

    expect(serverFalseOnsets(truth, probabilities)).toEqual([{ startMs: 4000, confirmedAtMs: 4256 }]);
  });

  it("counts an onset on an ack, because an ack is not a turn", () => {
    const truth = truthOf([label(1, 1024, 2016)], { acks: [1] });

    expect(serverFalseOnsets(truth, probabilitiesOf([[1024, 2016]], 100))).toHaveLength(1);
  });
});

describe("classifySpan", () => {
  const truth = truthOf(
    [label(1, 1000, 2000), label(2, 3000, 3200, "mm-hm")],
    { acks: [2] },
    [label(1, 3150, 3400, "cough")],
  );

  it("gives turn before ack, ack before event, and event before background", () => {
    expect(classifySpan(truth, 2050, 3000)).toEqual({ kind: "turn", turns: [1] });
    expect(classifySpan(truth, 3100, 3300)).toEqual({ kind: "ack", acks: [2] });
    expect(classifySpan(truth, 3350, 3500)).toEqual({ kind: "event", eventKind: "cough", events: [1] });
    expect(classifySpan(truth, 5000, 5100)).toEqual({ kind: "background" });
  });

  it("uses the tolerance of 100 ms on each side of a label", () => {
    expect(classifySpan(truth, 2100, 2150)).toEqual({ kind: "turn", turns: [1] });
    expect(classifySpan(truth, 2101, 2150)).toEqual({ kind: "background" });
    expect(classifySpan(truth, 800, 900)).toEqual({ kind: "turn", turns: [1] });
    expect(classifySpan(truth, 800, 899)).toEqual({ kind: "background" });
  });
});

describe("scoreBargeIn", () => {
  const truth = truthOf(
    [label(1, 1000, 2000), label(2, 3000, 3200, "okay"), label(3, 5000, 6000)],
    { acks: [2] },
    [label(1, 8000, 8300, "cough"), label(2, 9000, 9300, "echo")],
  );

  it("gives the onset delay of each hit turn, and the acks, events and background triggers", () => {
    const score = scoreBargeIn(
      truth,
      [
        { startMs: 1024, triggerAtMs: 1120 },
        { startMs: 1500, triggerAtMs: 1600 },
        { startMs: 3008, triggerAtMs: 3104 },
        { startMs: 8032, triggerAtMs: 8128 },
        { startMs: 12000, triggerAtMs: 12096 },
      ],
      20_000,
    );

    expect(score.onsetDelaysMs).toEqual([120, null]);
    expect(score.acksTriggered).toEqual([true]);
    expect(score.eventsTriggered).toEqual([true, false]);
    expect(score.backgroundTriggers).toBe(1);
    expect(score.classes.map((spanClass) => spanClass.kind)).toEqual(["turn", "turn", "ack", "event", "background"]);
  });

  it("excludes the labels and the events from the background time", () => {
    const overlap = truthOf([label(1, 1000, 2000)], {}, [label(1, 1500, 2500, "noise"), label(2, 59_900, 60_500, "echo")]);

    expect(scoreBargeIn(overlap, [], 60_000).backgroundMs).toBe(60_000 - 1500 - 100);
    expect(scoreBargeIn(truthOf([]), [], 60_000).backgroundMs).toBe(60_000);
  });

  it("throws a RangeError for a negative duration", () => {
    expect(() => scoreBargeIn(truth, [], -1)).toThrow(RangeError);
  });
});
