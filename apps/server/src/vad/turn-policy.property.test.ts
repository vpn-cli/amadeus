import fc from "fast-check";
import { describe, it } from "vitest";
import { DEFAULT_SEGMENTER_CONFIG, segmentProbabilities } from "./segmenter.js";
import {
  decideEndOfTurn,
  DEFAULT_TURN_POLICY_CONFIG,
  type TurnDecision,
  type TurnPolicyConfig,
} from "./turn-policy.js";

/** The window of the server segmenter in ms: 512 samples at 16 kHz. */
const WINDOW_MS =
  (DEFAULT_SEGMENTER_CONFIG.windowSamples * 1000) /
  DEFAULT_SEGMENTER_CONFIG.sampleRate;

/** A silence in ms from 0 to 5000: integers and doubles. */
const silenceArb = fc.oneof(
  fc.integer({ min: 0, max: 5000 }),
  fc.double({ min: 0, max: 5000, noNaN: true, noDefaultInfinity: true }),
);

/** A score from 0 to 1 (integers 0 and 1 included). */
const numericScoreArb = fc.oneof(
  fc.constantFrom(0, 0.3, 0.5, 0.7, 1),
  fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }),
);

/** A score from 0 to 1, or null (no score). */
const scoreArb = fc.oneof(fc.constant(null), numericScoreArb);

const msArb = fc.oneof(
  fc.integer({ min: 0, max: 5000 }),
  fc.double({ min: 0, max: 5000, noNaN: true, noDefaultInfinity: true }),
);

/** A valid config: 0 <= incomplete < complete <= 1 and 0 <= complete wait <= fixed wait <= incomplete wait. */
const configArb: fc.Arbitrary<TurnPolicyConfig> = fc
  .record({
    thresholds: fc
      .tuple(numericScoreArb, numericScoreArb)
      .filter(([a, b]) => a !== b)
      .map(([a, b]) => ({ low: Math.min(a, b), high: Math.max(a, b) })),
    waits: fc
      .tuple(msArb, msArb, msArb)
      .map(([a, b, c]) => {
        const low = Math.min(a, b, c);
        const high = Math.max(a, b, c);
        const middle = Math.min(Math.max(a, b), Math.max(b, c), Math.max(a, c));
        return { low, middle, high };
      }),
  })
  .map(({ thresholds, waits }) => ({
    incompleteThreshold: thresholds.low,
    completeThreshold: thresholds.high,
    completeSilenceMs: waits.low,
    endSilenceMs: waits.middle,
    incompleteSilenceMs: waits.high,
  }));

describe("turn-policy properties", () => {
  it("property: with no score, the decision is equal to the fixed wait of DEFAULT_SEGMENTER_CONFIG", () => {
    fc.assert(
      fc.property(silenceArb, (silenceMs) => {
        const expected: TurnDecision =
          silenceMs >= DEFAULT_SEGMENTER_CONFIG.endSilenceMs ? "end" : "wait";
        return (
          decideEndOfTurn(silenceMs, null) === expected &&
          decideEndOfTurn(silenceMs, null, DEFAULT_TURN_POLICY_CONFIG) ===
            expected
        );
      }),
      { seed: 20261224, numRuns: 1000 },
    );

    fc.assert(
      fc.property(configArb, silenceArb, (config, silenceMs) => {
        const expected: TurnDecision =
          silenceMs >= config.endSilenceMs ? "end" : "wait";
        return decideEndOfTurn(silenceMs, null, config) === expected;
      }),
      { seed: 20261224, numRuns: 1000 },
    );
  });

  it("property: with no score, the first end is at the vadEndMs of the server segmenter", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 8, max: 60 }),
        fc.integer({ min: 0, max: 40 }),
        (n, m) => {
          const probabilities = [
            ...Array.from({ length: n }, () => 0.9),
            ...Array.from({ length: m }, () => 0),
          ];
          const { segments } = segmentProbabilities(probabilities);
          if (segments.length !== 1) {
            return false;
          }
          const segment = segments[0];
          if (segment === undefined) {
            return false;
          }

          let k: number | null = null;
          for (let j = 1; j <= m; j += 1) {
            if (decideEndOfTurn(WINDOW_MS * j, null) === "end") {
              k = j;
              break;
            }
          }

          if (k === null) {
            return segment.endReason === "flush";
          }
          return (
            segment.endReason === "silence" && segment.vadEndMs === WINDOW_MS * k
          );
        },
      ),
      { seed: 20261224, numRuns: 1000 },
    );
  });

  it("property: a longer silence never changes end to wait", () => {
    fc.assert(
      fc.property(
        configArb,
        scoreArb,
        silenceArb,
        silenceArb,
        (config, score, x, y) => {
          const shorter = Math.min(x, y);
          const longer = Math.max(x, y);
          if (decideEndOfTurn(shorter, score, config) !== "end") {
            return true;
          }
          return decideEndOfTurn(longer, score, config) === "end";
        },
      ),
      { seed: 20261224, numRuns: 1000 },
    );
  });

  it("property: a higher score never changes end to wait", () => {
    fc.assert(
      fc.property(
        configArb,
        silenceArb,
        numericScoreArb,
        numericScoreArb,
        (config, silenceMs, x, y) => {
          const lower = Math.min(x, y);
          const higher = Math.max(x, y);
          if (decideEndOfTurn(silenceMs, lower, config) !== "end") {
            return true;
          }
          return decideEndOfTurn(silenceMs, higher, config) === "end";
        },
      ),
      { seed: 20261224, numRuns: 1000 },
    );
  });

  it("property: with the default config, each score gives the decision of no score", () => {
    fc.assert(
      fc.property(numericScoreArb, silenceArb, (score, silenceMs) => {
        return (
          decideEndOfTurn(silenceMs, score) === decideEndOfTurn(silenceMs, null) &&
          decideEndOfTurn(silenceMs, score, DEFAULT_TURN_POLICY_CONFIG) ===
            decideEndOfTurn(silenceMs, null, DEFAULT_TURN_POLICY_CONFIG)
        );
      }),
      { seed: 20261224, numRuns: 1000 },
    );
  });
});
