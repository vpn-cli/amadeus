import { describe, expect, it } from "vitest";
import { formatHelpMs, formatHitRate, scoreHelpQuery, summarizeHelpTimes } from "./report.js";

// Locked test of the verifier (run 20261225-0434-helpkb, subtask S3). Do not change it.

describe("verify S3: scoreHelpQuery", () => {
  it.each([
    ["a", ["a", "b"], true, true],
    ["a", ["b", "c", "a"], false, true],
    ["a", ["b", "c", "d", "a"], false, false],
    ["a", [], false, false],
    ["none", [], true, true],
    ["none", ["a"], false, false],
    ["none", ["a", "b", "c"], false, false],
    ["a", ["a"], true, true],
  ] as const)("expected %j, got %j gives hitAt1 %j and hitAt3 %j", (expected, got, hitAt1, hitAt3) => {
    expect(scoreHelpQuery(expected, got)).toEqual({ hitAt1, hitAt3 });
  });
});

describe("verify S3: formatHitRate", () => {
  it.each([
    [34, 40, "85.0 % (34 of 40)"],
    [1, 3, "33.3 % (1 of 3)"],
    [2, 3, "66.7 % (2 of 3)"],
    [3, 3, "100.0 % (3 of 3)"],
    [1, 8, "12.5 % (1 of 8)"],
    [0, 5, "0.0 % (0 of 5)"],
    [0, 0, "n/a (0 of 0)"],
  ])("%d of %d gives %j", (hits, n, text) => {
    expect(formatHitRate({ hits, n })).toBe(text);
  });
});

describe("verify S3: summarizeHelpTimes", () => {
  it("uses the nearest-rank method for the median and the p90", () => {
    expect(summarizeHelpTimes([4, 1, 3, 2])).toEqual({ medianMs: 2, p90Ms: 4, n: 4 });
    expect(summarizeHelpTimes([10, 9, 8, 7, 6, 5, 4, 3, 2, 1])).toEqual({ medianMs: 5, p90Ms: 9, n: 10 });
    expect(summarizeHelpTimes([7])).toEqual({ medianMs: 7, p90Ms: 7, n: 1 });
    expect(summarizeHelpTimes([0.5, 0.1, 0.3])).toEqual({ medianMs: 0.3, p90Ms: 0.5, n: 3 });
  });

  it("gives null, null and 0 for no sample", () => {
    expect(summarizeHelpTimes([])).toEqual({ medianMs: null, p90Ms: null, n: 0 });
  });

  it("does not sort the input as text", () => {
    expect(summarizeHelpTimes([10, 9, 100, 2])).toEqual({ medianMs: 9, p90Ms: 100, n: 4 });
  });
});

describe("verify S3: formatHelpMs", () => {
  it.each([
    [0.0123456, "0.012"],
    [0.25, "0.250"],
    [1.5, "1.500"],
    [12, "12.000"],
    [null, "n/a"],
  ])("%j gives %j", (value, text) => {
    expect(formatHelpMs(value)).toBe(text);
  });
});
