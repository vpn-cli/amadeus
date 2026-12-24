import { describe, expect, it } from "vitest";
import { DEFAULT_SEGMENTER_CONFIG } from "./segmenter.js";
import {
  decideEndOfTurn,
  DEFAULT_TURN_POLICY_CONFIG,
  requiredSilenceMs,
  type TurnPolicyConfig,
} from "./turn-policy.js";

const C: TurnPolicyConfig = {
  endSilenceMs: 550,
  completeThreshold: 0.7,
  completeSilenceMs: 256,
  incompleteThreshold: 0.3,
  incompleteSilenceMs: 1024,
};

describe("DEFAULT_TURN_POLICY_CONFIG", () => {
  it("has the plan values, and its 3 waits are the fixed wait of the segmenter", () => {
    expect(DEFAULT_TURN_POLICY_CONFIG).toEqual({
      endSilenceMs: 550,
      completeThreshold: 0.7,
      completeSilenceMs: 550,
      incompleteThreshold: 0.3,
      incompleteSilenceMs: 550,
    });
    expect(DEFAULT_TURN_POLICY_CONFIG.endSilenceMs).toBe(
      DEFAULT_SEGMENTER_CONFIG.endSilenceMs,
    );
    expect(DEFAULT_TURN_POLICY_CONFIG.completeSilenceMs).toBe(
      DEFAULT_SEGMENTER_CONFIG.endSilenceMs,
    );
    expect(DEFAULT_TURN_POLICY_CONFIG.incompleteSilenceMs).toBe(
      DEFAULT_SEGMENTER_CONFIG.endSilenceMs,
    );
  });
});

describe("decideEndOfTurn with the default config", () => {
  it.each([
    [549, null, "wait"],
    [550, null, "end"],
    [549, 1, "wait"],
    [550, 0, "end"],
    [0, null, "wait"],
    [549.9, 0.5, "wait"],
    [10_000, 0.5, "end"],
  ] as const)("silence %s ms, score %s -> %s", (silenceMs, score, expected) => {
    expect(decideEndOfTurn(silenceMs, score)).toBe(expected);
    expect(decideEndOfTurn(silenceMs, score, DEFAULT_TURN_POLICY_CONFIG)).toBe(
      expected,
    );
  });

  it("requiredSilenceMs is 550 ms for each score", () => {
    for (const score of [null, 0, 0.3, 0.5, 0.7, 1]) {
      expect(requiredSilenceMs(score)).toBe(550);
    }
  });
});

describe("config C", () => {
  it.each([
    [null, 550],
    [1, 256],
    [0.7, 256],
    [0.69, 550],
    [0.5, 550],
    [0.31, 550],
    [0.3, 1024],
    [0, 1024],
  ] as const)("requiredSilenceMs(%s) is %i ms", (score, expected) => {
    expect(requiredSilenceMs(score, C)).toBe(expected);
  });

  it.each([
    [255, 1, "wait"],
    [256, 1, "end"],
    [1023, 0, "wait"],
    [1024, 0, "end"],
    [550, null, "end"],
    [549, null, "wait"],
    [549, 0.5, "wait"],
    [550, 0.5, "end"],
  ] as const)("silence %i ms, score %s -> %s", (silenceMs, score, expected) => {
    expect(decideEndOfTurn(silenceMs, score, C)).toBe(expected);
  });

  it("does not change the config object", () => {
    const config = Object.freeze({ ...C });
    expect(decideEndOfTurn(600, 0.9, config)).toBe("end");
    expect(config).toEqual(C);
  });
});

describe("RangeError", () => {
  it.each([
    ["silence -1", -1, null],
    ["silence NaN", Number.NaN, null],
    ["silence Infinity", Number.POSITIVE_INFINITY, null],
    ["score 1.5", 100, 1.5],
    ["score -0.1", 100, -0.1],
    ["score NaN", 100, Number.NaN],
    ["score Infinity", 100, Number.POSITIVE_INFINITY],
  ] as const)("decideEndOfTurn throws for %s", (_name, silenceMs, score) => {
    expect(() => decideEndOfTurn(silenceMs, score)).toThrow(RangeError);
  });

  it.each([1.5, -0.1, Number.NaN])(
    "requiredSilenceMs throws for score %s",
    (score) => {
      expect(() => requiredSilenceMs(score)).toThrow(RangeError);
    },
  );

  it.each([
    ["completeSilenceMs: 600", { completeSilenceMs: 600 }],
    ["incompleteSilenceMs: 500", { incompleteSilenceMs: 500 }],
    ["incompleteThreshold: 0.7", { incompleteThreshold: 0.7 }],
    ["completeThreshold: 1.2", { completeThreshold: 1.2 }],
    ["endSilenceMs: NaN", { endSilenceMs: Number.NaN }],
    ["completeSilenceMs: -1", { completeSilenceMs: -1 }],
    ["incompleteThreshold: -0.1", { incompleteThreshold: -0.1 }],
    ["incompleteSilenceMs: Infinity", { incompleteSilenceMs: Number.POSITIVE_INFINITY }],
  ] as const)("throws for the default config with %s", (_name, change) => {
    const config: TurnPolicyConfig = { ...DEFAULT_TURN_POLICY_CONFIG, ...change };
    expect(() => decideEndOfTurn(100, null, config)).toThrow(RangeError);
    expect(() => requiredSilenceMs(null, config)).toThrow(RangeError);
  });

  it("does not throw for edge values of a valid config", () => {
    const config: TurnPolicyConfig = {
      endSilenceMs: 0,
      completeThreshold: 1,
      completeSilenceMs: 0,
      incompleteThreshold: 0,
      incompleteSilenceMs: 0,
    };
    expect(decideEndOfTurn(0, 1, config)).toBe("end");
    expect(decideEndOfTurn(0, 0, config)).toBe("end");
    expect(decideEndOfTurn(0, null, config)).toBe("end");
  });
});
