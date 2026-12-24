// Locked test of subtask S1 (run 20261224-0930-loadtest). The verifier wrote it before the code.
import { describe, expect, it } from "vitest";
import { percentile, round1, summarize } from "./stats.js";

const ONE_TO_HUNDRED: readonly number[] = Array.from({ length: 100 }, (_, i) => i + 1);

describe("round1", () => {
  it("rounds to one decimal place", () => {
    expect(round1(700.26)).toBe(700.3);
    expect(round1(708.24)).toBe(708.2);
    expect(round1(5)).toBe(5);
  });
});

describe("percentile (nearest rank)", () => {
  it("gives 50, 95 and 99 for the integers 1 to 100", () => {
    expect(percentile(ONE_TO_HUNDRED, 50)).toBe(50);
    expect(percentile(ONE_TO_HUNDRED, 95)).toBe(95);
    expect(percentile(ONE_TO_HUNDRED, 99)).toBe(99);
  });

  it("sorts a copy of an unsorted list", () => {
    expect(percentile([40, 10, 30, 20], 50)).toBe(20);
    expect(percentile([40, 10, 30, 20], 95)).toBe(40);
  });

  it("handles one value and p = 100", () => {
    expect(percentile([5], 99)).toBe(5);
    expect(percentile([3, 1, 2], 100)).toBe(3);
  });

  it("gives null for an empty list", () => {
    expect(percentile([], 50)).toBeNull();
  });

  it("throws a RangeError for p = 0, p = 101 and a NaN value", () => {
    expect(() => percentile([1, 2, 3], 0)).toThrow(RangeError);
    expect(() => percentile([1, 2, 3], 101)).toThrow(RangeError);
    expect(() => percentile([1, Number.NaN, 3], 50)).toThrow(RangeError);
  });

  it("does not change the input list", () => {
    const input = [40, 10, 30, 20];
    percentile(input, 50);
    percentile(input, 95);
    expect(input).toEqual([40, 10, 30, 20]);
  });

  it("does not round", () => {
    expect(percentile([0.123, 0.456], 100)).toBe(0.456);
  });
});

describe("summarize", () => {
  it("gives null statistics for an empty list", () => {
    expect(summarize([])).toEqual({ n: 0, p50: null, p95: null, p99: null, max: null });
  });

  it("rounds each statistic to one decimal place", () => {
    expect(summarize([708.24, 700.26])).toEqual({ n: 2, p50: 700.3, p95: 708.2, p99: 708.2, max: 708.2 });
  });
});
