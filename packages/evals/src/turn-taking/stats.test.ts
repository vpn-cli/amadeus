import { segmentProbabilities } from "@amadeus/server/src/vad/segmenter.js";
import { describe, expect, it } from "vitest";
import { effectiveEndSilenceMs, median, percentileNearestRank, wilsonInterval } from "./stats.js";

describe("median", () => {
  it("gives the middle value for an odd count", () => {
    expect(median([5, 1, 3])).toBe(3);
  });

  it("gives the mean of the two middle values for an even count", () => {
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });

  it("gives null for no values", () => {
    expect(median([])).toBeNull();
  });

  it("does not change the input", () => {
    const values = [3, 1, 2];
    median(values);
    expect(values).toEqual([3, 1, 2]);
  });
});

describe("percentileNearestRank", () => {
  it("gives the only value for n = 1", () => {
    expect(percentileNearestRank([7], 90)).toBe(7);
  });

  it("gives the largest value for n = 6 (rank 6)", () => {
    expect(percentileNearestRank([6, 1, 5, 2, 4, 3], 90)).toBe(6);
  });

  it("gives the 9th value for n = 10 (rank 9)", () => {
    expect(percentileNearestRank([10, 9, 8, 7, 6, 5, 4, 3, 2, 1], 90)).toBe(9);
  });

  it("gives rank 63 for n = 70, with no floating-point error", () => {
    const values = Array.from({ length: 70 }, (_, i) => i + 1);
    expect(percentileNearestRank(values, 90)).toBe(63);
  });

  it("gives null for no values, and throws a RangeError for a percent out of range", () => {
    expect(percentileNearestRank([], 90)).toBeNull();
    expect(() => percentileNearestRank([1], 0)).toThrow(RangeError);
    expect(() => percentileNearestRank([1], 101)).toThrow(RangeError);
  });
});

describe("wilsonInterval", () => {
  it("gives null for n = 0", () => {
    expect(wilsonInterval(0, 0)).toBeNull();
  });

  it("gives 0 to approximately 0.278 for 0 of 10", () => {
    const interval = wilsonInterval(0, 10);
    expect(interval?.low).toBe(0);
    expect(interval?.high).toBeCloseTo(0.2775, 4);
  });

  it("gives approximately 0.207 to 1 for 1 of 1", () => {
    const interval = wilsonInterval(1, 1);
    expect(interval?.low).toBeCloseTo(0.2065, 4);
    expect(interval?.high).toBe(1);
  });

  it("gives approximately 0.095 to 0.373 for 6 of 30", () => {
    const interval = wilsonInterval(6, 30);
    expect(interval?.low).toBeCloseTo(0.09505, 5);
    expect(interval?.high).toBeCloseTo(0.3731, 4);
  });

  it("throws a RangeError for counts that are not valid", () => {
    expect(() => wilsonInterval(3, 2)).toThrow(RangeError);
    expect(() => wilsonInterval(-1, 2)).toThrow(RangeError);
    expect(() => wilsonInterval(0.5, 2)).toThrow(RangeError);
  });
});

describe("effectiveEndSilenceMs", () => {
  it("rounds up to whole windows of 32 ms", () => {
    expect(effectiveEndSilenceMs(550)).toBe(576);
    expect(effectiveEndSilenceMs(256)).toBe(256);
    expect(effectiveEndSilenceMs(257)).toBe(288);
  });

  it("gives 32 ms or more", () => {
    expect(effectiveEndSilenceMs(0)).toBe(32);
    expect(effectiveEndSilenceMs(1)).toBe(32);
  });

  it.each([0, 1, 31, 32, 33, 256, 320, 550, 1024, 2048])("agrees with the vadEndMs of the server segmenter for %i ms", (ms) => {
    const probabilities = [...Array.from({ length: 10 }, () => 0.9), ...Array.from({ length: 100 }, () => 0)];
    const end = segmentProbabilities(probabilities, { endSilenceMs: ms }).events.find(
      (event) => event.type === "speech_end",
    );

    expect(end?.type === "speech_end" ? end.vadEndMs : null).toBe(effectiveEndSilenceMs(ms));
  });
});
