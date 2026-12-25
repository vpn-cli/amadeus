// Tests of the minimum score selection and the leave-one-out count. No model file and no network.
import { describe, expect, it } from "vitest";
import { applyMinScore, countHits, gridOf, leaveOneOut, selectMinScore, type RankedQuery } from "./threshold.js";

const QUERIES: RankedQuery[] = [
  // A hit at 1 with a high score.
  { id: "q1", expected: "a", ranked: [{ id: "a", score: 0.8 }, { id: "b", score: 0.4 }] },
  // A hit at 3 only.
  { id: "q2", expected: "b", ranked: [{ id: "a", score: 0.6 }, { id: "b", score: 0.5 }] },
  // 'none': a hit only when no score reaches the minimum.
  { id: "q3", expected: "none", ranked: [{ id: "c", score: 0.3 }] },
];

describe("gridOf", () => {
  it("gives the values with no float drift", () => {
    expect(gridOf(0, 0.3, 0.1)).toEqual([0, 0.1, 0.2, 0.3]);
    expect(gridOf(0, 1, 0.01)).toHaveLength(101);
    expect(gridOf(0, 6, 0.25).at(-1)).toBe(6);
    expect(() => gridOf(1, 0, 0.1)).toThrow(RangeError);
    expect(() => gridOf(0, 1, 0)).toThrow(RangeError);
  });
});

describe("applyMinScore and countHits", () => {
  it("keeps the hits with a score of the minimum or more", () => {
    expect(applyMinScore(QUERIES[0] as RankedQuery, 0.4).got).toEqual(["a", "b"]);
    expect(applyMinScore(QUERIES[0] as RankedQuery, 0.41).got).toEqual(["a"]);
  });

  it("uses the hit rule of the help search report", () => {
    expect(countHits(QUERIES, 0)).toEqual({ at1: 1, at3: 2 });
    expect(countHits(QUERIES, 0.31)).toEqual({ at1: 2, at3: 3 });
    expect(countHits(QUERIES, 0.55)).toEqual({ at1: 2, at3: 2 });
  });
});

describe("selectMinScore", () => {
  it("selects the most hits at 1, then the most hits at 3, then the lower value", () => {
    expect(selectMinScore(QUERIES, [0, 0.31, 0.4, 0.55])).toBe(0.31);
    expect(selectMinScore(QUERIES, [0.55, 0.6])).toBe(0.55);
    expect(() => selectMinScore(QUERIES, [])).toThrow(RangeError);
  });
});

describe("leaveOneOut", () => {
  it("scores each query with a minimum score that the other queries selected", () => {
    const grid = [0, 0.31, 0.55];
    const loo = leaveOneOut(QUERIES, grid);
    // Without q1: 0.31 and 0.55 give 1 hit at 1 each, and 0.31 gives more hits at 3.
    // Without q2: 0.31 and 0.55 give 2 hits at 1 and 2 hits at 3, and 0.31 is lower.
    // Without q3: 0 and 0.31 give 1 hit at 1 and 2 hits at 3, and 0 is lower.
    expect(loo.minScores).toEqual([0.31, 0.31, 0]);
    expect(loo.results.map((r) => r.got)).toEqual([["a", "b"], ["a", "b"], ["c"]]);
  });
});
