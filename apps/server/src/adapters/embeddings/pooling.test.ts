// Tests of the pooling and the cosine score. No model file and no network.
import { describe, expect, it } from "vitest";
import { dot, l2Normalize, poolTokens } from "./pooling.js";

// 3 tokens of 2 values each.
const HIDDEN = new Float32Array([1, 2, 3, 4, 5, 9]);

describe("poolTokens", () => {
  it("mean pooling gives the mean of each value over all tokens", () => {
    expect([...poolTokens(HIDDEN, 3, 2, "mean")]).toEqual([3, 5]);
  });

  it("cls pooling gives the vector of the first token", () => {
    expect([...poolTokens(HIDDEN, 3, 2, "cls")]).toEqual([1, 2]);
  });

  it("throws when the shape does not agree", () => {
    expect(() => poolTokens(HIDDEN, 2, 2, "mean")).toThrow(RangeError);
    expect(() => poolTokens(HIDDEN, 0, 2, "mean")).toThrow(RangeError);
    expect(() => poolTokens(HIDDEN, 3, 0, "cls")).toThrow(RangeError);
  });
});

describe("l2Normalize and dot", () => {
  it("gives a vector of length 1", () => {
    const v = l2Normalize(new Float32Array([3, 4]));
    expect(v[0]).toBeCloseTo(0.6, 6);
    expect(v[1]).toBeCloseTo(0.8, 6);
    expect(dot(v, v)).toBeCloseTo(1, 6);
  });

  it("keeps a zero vector at zero", () => {
    expect([...l2Normalize(new Float32Array([0, 0]))]).toEqual([0, 0]);
  });

  it("dot of 2 unit vectors is the cosine", () => {
    const a = l2Normalize(new Float32Array([1, 0]));
    const b = l2Normalize(new Float32Array([1, 1]));
    expect(dot(a, b)).toBeCloseTo(Math.SQRT1_2, 6);
    expect(() => dot(a, new Float32Array(3))).toThrow(RangeError);
  });
});
