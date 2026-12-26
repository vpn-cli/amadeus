import { describe, expect, it } from "vitest";
import {
  formatMeasureLine,
  nearestRank,
  runFailoverMeasure,
  type FailoverMeasureResult,
} from "./llm-failover-cost.js";

// This test checks only counts and text forms. It asserts no time value:
// the time values come from real time, and only the script run reports them.
describe("llm-failover-cost", () => {
  it("mode before: model 1 gets 1 request in each turn, and model 2 gives each first token", async () => {
    const fixedNow = (): number => 1_000;
    const before = await runFailoverMeasure({ mode: "before", turns: 3, delayMs: 0, now: fixedNow });
    expect(before.mode).toBe("before");
    expect(before.turns).toBe(3);
    expect(before.delayMs).toBe(0);
    expect(before.model1Requests).toBe(3);
    expect(before.model2Requests).toBe(3);
    expect(before.ttftMs).toHaveLength(3);
  });

  it("mode after: the shared memory skips model 1 after its first 429", async () => {
    const fixedNow = (): number => 1_000;
    const after = await runFailoverMeasure({ mode: "after", turns: 3, delayMs: 0, now: fixedNow });
    expect(after.mode).toBe("after");
    expect(after.turns).toBe(3);
    expect(after.model1Requests).toBe(1);
    expect(after.model2Requests).toBe(3);
    expect(after.ttftMs).toHaveLength(3);
  });

  it("nearestRank gives the nearest-rank percentile of the sorted values", () => {
    expect(nearestRank([5, 1, 3, 2, 4], 0.5)).toBe(3);
    expect(nearestRank([5, 1, 3, 2, 4], 0.9)).toBe(5);
    expect(nearestRank([7], 0.9)).toBe(7);
  });

  it("formatMeasureLine gives the RESULT line", () => {
    const after: FailoverMeasureResult = {
      mode: "after",
      turns: 5,
      delayMs: 200,
      model1Requests: 1,
      model2Requests: 5,
      ttftMs: [210.04, 205.5, 230.26, 201, 260.9],
    };
    expect(formatMeasureLine(after)).toBe(
      "RESULT mode=after n=5 unit=ms model1_requests=1 first_token_median_ms=210.0 first_token_p90_ms=260.9",
    );
    const before: FailoverMeasureResult = {
      mode: "before",
      turns: 2,
      delayMs: 200,
      model1Requests: 2,
      model2Requests: 2,
      ttftMs: [412.3, 401.2],
    };
    expect(formatMeasureLine(before)).toBe(
      "RESULT mode=before n=2 unit=ms model1_requests=2 first_token_median_ms=401.2 first_token_p90_ms=412.3",
    );
  });
});
