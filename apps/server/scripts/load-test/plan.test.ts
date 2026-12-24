// Locked test of subtask S1 (run 20261224-0930-loadtest). The verifier wrote it before the code.
import { describe, expect, it } from "vitest";
import {
  DEFAULT_STEP_PLAN,
  DEFAULT_TIME_LIMIT_MS,
  HARD_TIME_LIMIT_MS,
  STEP_OVERHEAD_MS,
  type StepPlanConfig,
  type StepRecord,
  nextCallCount,
  searchBounds,
  stepFitsTimeLimit,
  stopReasonOf,
  validateStepPlan,
} from "./plan.js";

/** Runs the step plan with a pass function and gives the history. A loop of more than 60 steps is a defect. */
function simulate(config: StepPlanConfig, passes: (calls: number) => boolean): StepRecord[] {
  const history: StepRecord[] = [];
  for (let i = 0; i < 60; i += 1) {
    const calls = nextCallCount(config, history);
    if (calls === null) return history;
    history.push({ calls, passed: passes(calls) });
  }
  throw new Error(`the step plan did not stop: ${history.map((step) => step.calls).join(", ")}`);
}
const callsOf = (history: readonly StepRecord[]): number[] => history.map((step) => step.calls);

describe("DEFAULT_STEP_PLAN and the time limits", () => {
  it("has the default values", () => {
    expect(DEFAULT_STEP_PLAN).toEqual({ start: 8, factor: 2, max: 512, resolution: 1 });
    expect(DEFAULT_TIME_LIMIT_MS).toBe(840000);
    expect(HARD_TIME_LIMIT_MS).toBe(900000);
    expect(STEP_OVERHEAD_MS).toBe(20000);
  });
});

describe("nextCallCount, searchBounds and stopReasonOf", () => {
  it("finds 106 when a step passes only for calls <= 106", () => {
    const history = simulate(DEFAULT_STEP_PLAN, (calls) => calls <= 106);
    expect(callsOf(history)).toEqual([8, 16, 32, 64, 128, 96, 112, 104, 108, 106, 107]);
    expect(nextCallCount(DEFAULT_STEP_PLAN, history)).toBeNull();
    expect(searchBounds(history)).toEqual({ lo: 106, hi: 107 });
    expect(stopReasonOf(DEFAULT_STEP_PLAN, history)).toBe("resolved");
  });

  it("goes down to 1 when each step fails", () => {
    const history = simulate(DEFAULT_STEP_PLAN, () => false);
    expect(callsOf(history)).toEqual([8, 4, 2, 1]);
    expect(searchBounds(history)).toEqual({ lo: 0, hi: 1 });
    expect(stopReasonOf(DEFAULT_STEP_PLAN, history)).toBe("resolved");
  });

  it("stops at the maximum when each step passes", () => {
    const history = simulate(DEFAULT_STEP_PLAN, () => true);
    expect(callsOf(history)).toEqual([8, 16, 32, 64, 128, 256, 512]);
    expect(searchBounds(history)).toEqual({ lo: 512, hi: null });
    expect(stopReasonOf(DEFAULT_STEP_PLAN, history)).toBe("max_reached");
  });

  it("searches between 8 and 16 when a step passes only for calls <= 8", () => {
    const history = simulate(DEFAULT_STEP_PLAN, (calls) => calls <= 8);
    expect(callsOf(history)).toEqual([8, 16, 12, 10, 9]);
    expect(searchBounds(history)).toEqual({ lo: 8, hi: 9 });
  });

  it("limits the last step to a maximum that is not a power of the factor", () => {
    const config: StepPlanConfig = { start: 8, factor: 2, max: 100, resolution: 1 };
    const history = simulate(config, () => true);
    expect(callsOf(history)).toEqual([8, 16, 32, 64, 100]);
    expect(stopReasonOf(config, history)).toBe("max_reached");
  });

  it("stops at the resolution", () => {
    const config: StepPlanConfig = { start: 8, factor: 2, max: 512, resolution: 4 };
    const history = simulate(config, (calls) => calls <= 106);
    expect(callsOf(history)).toEqual([8, 16, 32, 64, 128, 96, 112, 104, 108]);
    expect(searchBounds(history)).toEqual({ lo: 104, hi: 108 });
    expect(stopReasonOf(config, history)).toBe("resolved");
  });

  it("does 2 steps for start 192, max 192 and resolution 96", () => {
    const config: StepPlanConfig = { start: 192, factor: 2, max: 192, resolution: 96 };
    const history = simulate(config, (calls) => calls <= 100);
    expect(callsOf(history)).toEqual([192, 96]);
  });

  it("ignores a passed step above the smallest failed step", () => {
    const history: StepRecord[] = [
      { calls: 8, passed: true },
      { calls: 16, passed: false },
      { calls: 32, passed: true },
    ];
    expect(searchBounds(history)).toEqual({ lo: 8, hi: 16 });
    expect(nextCallCount(DEFAULT_STEP_PLAN, history)).toBe(12);
  });

  it("gives no stop reason before the first step", () => {
    expect(searchBounds([])).toEqual({ lo: 0, hi: null });
    expect(nextCallCount(DEFAULT_STEP_PLAN, [])).toBe(8);
    expect(stopReasonOf(DEFAULT_STEP_PLAN, [])).toBeNull();
  });
});

describe("stepFitsTimeLimit", () => {
  it("accepts a step that ends at the time limit and rejects a later one", () => {
    expect(stepFitsTimeLimit(790000, 30000, 840000)).toBe(true);
    expect(stepFitsTimeLimit(800000, 30000, 840000)).toBe(false);
  });
});

describe("validateStepPlan", () => {
  it("accepts the default plan", () => {
    expect(validateStepPlan(DEFAULT_STEP_PLAN)).toBeNull();
  });

  const bad: readonly (readonly [string, StepPlanConfig])[] = [
    ["start 0", { ...DEFAULT_STEP_PLAN, start: 0 }],
    ["factor 1", { ...DEFAULT_STEP_PLAN, factor: 1 }],
    ["max below start", { ...DEFAULT_STEP_PLAN, start: 16, max: 8 }],
    ["resolution 0", { ...DEFAULT_STEP_PLAN, resolution: 0 }],
    ["start 1.5", { ...DEFAULT_STEP_PLAN, start: 1.5 }],
  ];
  for (const [label, config] of bad) {
    it(`gives a problem text for ${label}`, () => {
      const problem = validateStepPlan(config);
      expect(typeof problem).toBe("string");
      expect((problem ?? "").length).toBeGreaterThan(0);
    });
  }
});
