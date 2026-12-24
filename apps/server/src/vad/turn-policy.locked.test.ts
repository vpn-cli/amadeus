// Locked contract test of run 20261224-0212-eot, subtask S1. The verifier wrote it from the plan.
// Do not change this file. If it is wrong, report a dispute.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DEFAULT_SEGMENTER_CONFIG, segmentProbabilities, VadHysteresisSegmenter } from "./segmenter.js";
import {
  decideEndOfTurn,
  DEFAULT_TURN_POLICY_CONFIG,
  requiredSilenceMs,
  type TurnDecision,
  type TurnPolicyConfig,
} from "./turn-policy.js";

/** The config C of the acceptance criteria. */
const C: TurnPolicyConfig = {
  endSilenceMs: 550,
  completeThreshold: 0.7,
  completeSilenceMs: 256,
  incompleteThreshold: 0.3,
  incompleteSilenceMs: 1024,
};

const SCORES: readonly (number | null)[] = [null, 0, 0.1, 0.25, 0.3, 0.5, 0.7, 0.75, 0.9, 1];

/** The default config, and the default with each pair of waits, with the default thresholds and with 0.75 / 0.25: 33 configs. */
function sweepConfigs(): TurnPolicyConfig[] {
  const configs: TurnPolicyConfig[] = [DEFAULT_TURN_POLICY_CONFIG];
  for (const thresholds of [
    { completeThreshold: DEFAULT_TURN_POLICY_CONFIG.completeThreshold, incompleteThreshold: DEFAULT_TURN_POLICY_CONFIG.incompleteThreshold },
    { completeThreshold: 0.75, incompleteThreshold: 0.25 },
  ]) {
    for (const completeSilenceMs of [256, 384, 448, 550]) {
      for (const incompleteSilenceMs of [550, 768, 1024, 2048]) {
        configs.push({ ...DEFAULT_TURN_POLICY_CONFIG, ...thresholds, completeSilenceMs, incompleteSilenceMs });
      }
    }
  }
  return configs;
}

/** The first integer silence in ms from 0 to maxMs with the decision "end", or null. */
function firstEndMs(score: number | null, config: TurnPolicyConfig, maxMs = 6000): number | null {
  for (let silenceMs = 0; silenceMs <= maxMs; silenceMs += 1) {
    if (decideEndOfTurn(silenceMs, score, config) === "end") {
      return silenceMs;
    }
  }
  return null;
}

function isDecision(value: unknown): value is TurnDecision {
  return value === "end" || value === "wait";
}

describe("turn-policy (locked): default config", () => {
  it("DEFAULT_TURN_POLICY_CONFIG has the values of the plan, and its 3 waits are the fixed wait of the segmenter", () => {
    expect(DEFAULT_TURN_POLICY_CONFIG).toEqual({
      endSilenceMs: 550,
      completeThreshold: 0.7,
      completeSilenceMs: 550,
      incompleteThreshold: 0.3,
      incompleteSilenceMs: 550,
    });
    expect(DEFAULT_TURN_POLICY_CONFIG.endSilenceMs).toBe(DEFAULT_SEGMENTER_CONFIG.endSilenceMs);
    expect(DEFAULT_TURN_POLICY_CONFIG.completeSilenceMs).toBe(DEFAULT_SEGMENTER_CONFIG.endSilenceMs);
    expect(DEFAULT_TURN_POLICY_CONFIG.incompleteSilenceMs).toBe(DEFAULT_SEGMENTER_CONFIG.endSilenceMs);
  });

  it("the segmenter config of the base commit is unchanged", () => {
    expect(DEFAULT_SEGMENTER_CONFIG).toEqual({
      sampleRate: 16000,
      windowSamples: 512,
      onsetThreshold: 0.5,
      offsetThreshold: 0.35,
      minSpeechMs: 250,
      endSilenceMs: 550,
      pendingGapMs: 96,
      maxSpeechMs: 30_000,
    });
  });

  it("gives the 4 examples of the default config", () => {
    expect(decideEndOfTurn(549, null)).toBe("wait");
    expect(decideEndOfTurn(550, null)).toBe("end");
    expect(decideEndOfTurn(549, 1)).toBe("wait");
    expect(decideEndOfTurn(550, 0)).toBe("end");
  });

  it("with no score, gives end exactly when silenceMs >= 550, for 0 to 4000 ms in steps of 0.5 ms", () => {
    const wrong: number[] = [];
    for (let step = 0; step <= 8000; step += 1) {
      const silenceMs = step / 2;
      const expected: TurnDecision = silenceMs >= DEFAULT_SEGMENTER_CONFIG.endSilenceMs ? "end" : "wait";
      if (decideEndOfTurn(silenceMs, null, DEFAULT_TURN_POLICY_CONFIG) !== expected) {
        wrong.push(silenceMs);
      }
    }
    expect(wrong).toEqual([]);
    expect(decideEndOfTurn(549.5, null)).toBe("wait");
  });

  it("with the default config, each score gives the decision of no score (no production value is selected)", () => {
    const wrong: string[] = [];
    for (const score of SCORES) {
      for (let silenceMs = 0; silenceMs <= 6000; silenceMs += 1) {
        const expected: TurnDecision = silenceMs >= 550 ? "end" : "wait";
        if (decideEndOfTurn(silenceMs, score) !== expected) {
          wrong.push(`${String(score)}@${silenceMs}`);
        }
      }
      expect(requiredSilenceMs(score)).toBe(550);
    }
    expect(wrong.slice(0, 5)).toEqual([]);
  });
});

describe("turn-policy (locked): config C", () => {
  it("requiredSilenceMs gives the wait of each score class", () => {
    expect(requiredSilenceMs(null, C)).toBe(550);
    expect(requiredSilenceMs(1, C)).toBe(256);
    expect(requiredSilenceMs(0.7, C)).toBe(256);
    expect(requiredSilenceMs(0.69, C)).toBe(550);
    expect(requiredSilenceMs(0.5, C)).toBe(550);
    expect(requiredSilenceMs(0.31, C)).toBe(550);
    expect(requiredSilenceMs(0.3, C)).toBe(1024);
    expect(requiredSilenceMs(0, C)).toBe(1024);
  });

  it("decideEndOfTurn gives the decisions of the examples", () => {
    expect(decideEndOfTurn(255, 1, C)).toBe("wait");
    expect(decideEndOfTurn(256, 1, C)).toBe("end");
    expect(decideEndOfTurn(1023, 0, C)).toBe("wait");
    expect(decideEndOfTurn(1024, 0, C)).toBe("end");
    expect(decideEndOfTurn(550, null, C)).toBe("end");
  });

  it("with thresholds 0.75 and 0.25, the first end is at 256 ms for the score 1, 1024 ms for the score 0 and 550 ms for no score", () => {
    const config: TurnPolicyConfig = {
      ...DEFAULT_TURN_POLICY_CONFIG,
      completeSilenceMs: 256,
      incompleteSilenceMs: 1024,
      completeThreshold: 0.75,
      incompleteThreshold: 0.25,
    };
    expect(firstEndMs(1, config)).toBe(256);
    expect(firstEndMs(0, config)).toBe(1024);
    expect(firstEndMs(null, config)).toBe(550);
  });
});

describe("turn-policy (locked): RangeError", () => {
  it("throws a RangeError for a bad silence or a bad score", () => {
    expect(() => decideEndOfTurn(-1, null)).toThrow(RangeError);
    expect(() => decideEndOfTurn(Number.NaN, null)).toThrow(RangeError);
    expect(() => decideEndOfTurn(Number.POSITIVE_INFINITY, null)).toThrow(RangeError);
    expect(() => decideEndOfTurn(100, 1.5)).toThrow(RangeError);
    expect(() => decideEndOfTurn(100, -0.1)).toThrow(RangeError);
    expect(() => decideEndOfTurn(100, Number.NaN)).toThrow(RangeError);
    expect(() => requiredSilenceMs(1.5)).toThrow(RangeError);
    expect(() => requiredSilenceMs(Number.NaN)).toThrow(RangeError);
  });

  it.each([
    ["completeSilenceMs: 600", { completeSilenceMs: 600 }],
    ["incompleteSilenceMs: 500", { incompleteSilenceMs: 500 }],
    ["incompleteThreshold: 0.7", { incompleteThreshold: 0.7 }],
    ["completeThreshold: 1.2", { completeThreshold: 1.2 }],
    ["endSilenceMs: NaN", { endSilenceMs: Number.NaN }],
  ] as const)("throws a RangeError for the default config with %s", (_name, change) => {
    const config: TurnPolicyConfig = { ...DEFAULT_TURN_POLICY_CONFIG, ...change };
    expect(() => decideEndOfTurn(100, null, config)).toThrow(RangeError);
    expect(() => requiredSilenceMs(null, config)).toThrow(RangeError);
  });
});

describe("turn-policy (locked): monotonic and bounded", () => {
  const configs = sweepConfigs();

  it("has 33 sweep configs, and each is valid", () => {
    expect(configs).toHaveLength(33);
    for (const config of configs) {
      expect(() => requiredSilenceMs(null, config)).not.toThrow();
    }
  });

  it("a longer silence never changes end to wait, each result is end or wait, and each config ends at 6000 ms or less", () => {
    const problems: string[] = [];
    configs.forEach((config, c) => {
      for (const score of SCORES) {
        let ended = false;
        for (let silenceMs = 0; silenceMs <= 6000; silenceMs += 1) {
          const decision = decideEndOfTurn(silenceMs, score, config);
          if (!isDecision(decision)) {
            problems.push(`config ${c} score ${String(score)} at ${silenceMs}: ${String(decision)}`);
            break;
          }
          if (ended && decision === "wait") {
            problems.push(`config ${c} score ${String(score)}: wait at ${silenceMs} after an end`);
            break;
          }
          ended ||= decision === "end";
        }
        if (!ended) {
          problems.push(`config ${c} score ${String(score)}: no end at 6000 ms or less`);
        }
      }
    });
    expect(problems.slice(0, 5)).toEqual([]);
  });

  it("a higher score never changes end to wait", () => {
    const numbers = SCORES.filter((score): score is number => score !== null);
    const problems: string[] = [];
    configs.forEach((config, c) => {
      for (let silenceMs = 0; silenceMs <= 2100; silenceMs += 4) {
        let ended = false;
        for (const score of numbers) {
          const decision = decideEndOfTurn(silenceMs, score, config);
          if (ended && decision === "wait") {
            problems.push(`config ${c} at ${silenceMs}: wait for score ${score} after an end`);
          }
          ended ||= decision === "end";
        }
      }
    });
    expect(problems.slice(0, 5)).toEqual([]);
  });

  it("does not change a frozen config, and two calls with the same input give the same result", () => {
    const config = Object.freeze({ ...DEFAULT_TURN_POLICY_CONFIG, completeSilenceMs: 256, incompleteSilenceMs: 1024 });
    const copy = { ...config };
    const first = SCORES.map((score) => decideEndOfTurn(600, score, config));
    const second = SCORES.map((score) => decideEndOfTurn(600, score, config));
    expect(second).toEqual(first);
    expect(SCORES.map((score) => requiredSilenceMs(score, config))).toEqual(SCORES.map((score) => requiredSilenceMs(score, config)));
    expect(config).toEqual(copy);
  });
});

describe("turn-policy (locked): equal to the real segmenter with no score", () => {
  it("n speech windows and then m silent windows: the first end of the policy is the vadEndMs of the segmenter", () => {
    const problems: string[] = [];
    for (let n = 8; n <= 60; n += 1) {
      for (let m = 0; m <= 40; m += 1) {
        const probabilities = [...Array.from({ length: n }, () => 0.9), ...Array.from({ length: m }, () => 0)];
        const { segments } = segmentProbabilities(probabilities);
        let k: number | null = null;
        for (let j = 1; j <= m; j += 1) {
          if (decideEndOfTurn(32 * j, null) === "end") {
            k = j;
            break;
          }
        }
        const segment = segments[0];
        const ok =
          segments.length === 1 &&
          segment !== undefined &&
          (k === null ? segment.endReason === "flush" : segment.endReason === "silence" && segment.vadEndMs === 32 * k);
        if (!ok) {
          problems.push(`n=${n} m=${m} k=${String(k)}: ${JSON.stringify(segments)}`);
        }
      }
    }
    expect(problems.slice(0, 3)).toEqual([]);
  });

  it.each([
    [512, 576],
    [320, 560],
    [160, 550],
    [16, 550],
  ] as const)("windows of %i samples: the segmenter and the policy end at the same silence (%i ms)", (windowSamples, expectedMs) => {
    const windowMs = (windowSamples * 1000) / DEFAULT_SEGMENTER_CONFIG.sampleRate;
    const segmenter = new VadHysteresisSegmenter({ windowSamples });
    const speechWindows = Math.ceil(400 / windowMs);
    let started = false;
    for (let i = 0; i < speechWindows; i += 1) {
      started ||= segmenter.push(0.9).some((event) => event.type === "speech_start");
    }
    expect(started).toBe(true);

    let segmenterEndMs: number | null = null;
    for (let j = 1; j * windowMs <= 2000; j += 1) {
      const events = segmenter.push(0);
      if (events.some((event) => event.type === "speech_end" && event.reason === "silence")) {
        segmenterEndMs = j * windowMs;
        break;
      }
    }
    let policyEndMs: number | null = null;
    for (let j = 1; j * windowMs <= 2000; j += 1) {
      if (decideEndOfTurn(j * windowMs, null) === "end") {
        policyEndMs = j * windowMs;
        break;
      }
    }
    expect(segmenterEndMs).toBe(expectedMs);
    expect(policyEndMs).toBe(expectedMs);
  });

  it("on random probability sequences, the policy with no score ends exactly where the segmenter ends for silence", () => {
    const runArb = fc.record({
      voiced: fc.boolean(),
      length: fc.integer({ min: 1, max: 30 }),
      level: fc.constantFrom(0, 1, 2, 3),
    });
    const sequenceArb = fc.array(runArb, { minLength: 1, maxLength: 80 }).map((runs) => {
      const voicedLevels = [0.35, 0.45, 0.6, 0.9];
      const silentLevels = [0, 0.05, 0.2, 0.34];
      const out: number[] = [];
      for (const run of runs) {
        const value = (run.voiced ? voicedLevels : silentLevels)[run.level] ?? 0;
        for (let i = 0; i < run.length && out.length < 400; i += 1) {
          out.push(value);
        }
      }
      while (out.length < 400) {
        out.push(0);
      }
      return out;
    });

    fc.assert(
      fc.property(sequenceArb, (probabilities) => {
        const segmenter = new VadHysteresisSegmenter();
        const offset = DEFAULT_SEGMENTER_CONFIG.offsetThreshold;
        let lastVoicedEndMs = 0;
        for (let k = 0; k < probabilities.length; k += 1) {
          const probability = probabilities[k] ?? 0;
          const windowEndMs = 32 * (k + 1);
          const before = segmenter.state;
          const events = segmenter.push(probability);
          const segmenterEnd = events.some((event) => event.type === "speech_end" && event.reason === "silence");
          if (before === "speaking" && probability < offset) {
            const policyEnd = decideEndOfTurn(windowEndMs - lastVoicedEndMs, null) === "end";
            if (policyEnd !== segmenterEnd) {
              return false;
            }
          } else if (segmenterEnd) {
            return false;
          }
          if (events.some((event) => event.type === "speech_start") || (before === "speaking" && probability >= offset)) {
            lastVoicedEndMs = windowEndMs;
          }
        }
        return true;
      }),
      { seed: 20261224, numRuns: 300 },
    );
  });
});
