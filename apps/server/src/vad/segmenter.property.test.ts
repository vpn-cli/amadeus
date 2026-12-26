import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { VadHysteresisSegmenter as BaseSegmenter } from "./__test__/segmenter-base.js";
import { VadHysteresisSegmenter, type SegmenterEvent } from "./segmenter.js";
import { decideEndOfTurn, DEFAULT_TURN_POLICY_CONFIG } from "./turn-policy.js";

// Locked test of the verifier (run 20261226-1012-turnrt, subtask S1).
// Requirement 10: with the default input, the segmenter gives the events of the base commit e1488fe.

const NUM_RUNS = 1000;

/** A probability: the thresholds and their neighbours, and random values from 0 to 1. */
const probabilityArb = fc.oneof(
  fc.constantFrom(0, 0.1, 0.34, 0.35, 0.36, 0.49, 0.5, 0.51, 0.9, 1),
  fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }),
);

/**
 * A list of probabilities made of runs of equal values, so that a list can hold
 * a speech segment and a silence of 576 ms (18 windows) or more.
 */
const scriptArb = fc
  .array(fc.tuple(probabilityArb, fc.integer({ min: 1, max: 40 })), {
    minLength: 0,
    maxLength: 14,
  })
  .map((runs) => runs.flatMap(([p, n]) => Array.from({ length: n }, () => p)));

/** A score from 0 to 1, or null (no score). */
const scoreArb = fc.oneof(
  fc.constant(null),
  fc.constantFrom(0, 0.3, 0.5, 0.7, 1),
  fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }),
);

function hasSilenceEnd(events: readonly SegmenterEvent[]): boolean {
  return events.some((e) => e.type === "speech_end" && e.reason === "silence");
}

describe("VadHysteresisSegmenter against the base commit", () => {
  it("default input gives the events of the base commit", () => {
    let listsWithSilenceEnd = 0;
    fc.assert(
      fc.property(scriptArb, (script) => {
        const current = new VadHysteresisSegmenter();
        const base = new BaseSegmenter();
        const seen: SegmenterEvent[] = [];
        for (const p of script) {
          const events = current.push(p);
          expect(events).toEqual(base.push(p));
          seen.push(...events);
        }
        expect(current.flush()).toEqual(base.flush());
        if (hasSilenceEnd(seen)) {
          listsWithSilenceEnd += 1;
        }
      }),
      { numRuns: NUM_RUNS },
    );
    expect(listsWithSilenceEnd).toBeGreaterThan(0);
  });

  it("the default policy as the decider gives the events of the base commit", () => {
    let listsWithSilenceEnd = 0;
    fc.assert(
      fc.property(scriptArb, scoreArb, (script, score) => {
        const current = new VadHysteresisSegmenter();
        const base = new BaseSegmenter();
        const decider = (ms: number): boolean =>
          decideEndOfTurn(ms, score, DEFAULT_TURN_POLICY_CONFIG) === "end";
        const seen: SegmenterEvent[] = [];
        for (const p of script) {
          const events = current.push(p, decider);
          expect(events).toEqual(base.push(p));
          seen.push(...events);
        }
        expect(current.flush()).toEqual(base.flush());
        if (hasSilenceEnd(seen)) {
          listsWithSilenceEnd += 1;
        }
      }),
      { numRuns: NUM_RUNS },
    );
    expect(listsWithSilenceEnd).toBeGreaterThan(0);
  });
});
