import { describe, expect, it } from "vitest";
import { checkRequestBudget, MAX_PLANNED_REQUESTS_PER_DAY, REQUEST_MARGIN_PERCENT, requiredRequests } from "./budget.js";

describe("the request budget", () => {
  it("needs planned + 10% + 1 remaining requests", () => {
    expect(REQUEST_MARGIN_PERCENT).toBe(10);
    expect([0, 1, 3, 9, 10, 40, 90].map(requiredRequests)).toEqual([0, 3, 5, 11, 12, 45, 100]);

    expect(checkRequestBudget(40, 45)).toEqual({ planned: 40, required: 45, remaining: 45, ok: true, problem: null });
    const short = checkRequestBudget(40, 44);
    expect(short.ok).toBe(false);
    expect(short.required).toBe(45);
    expect(short.problem).toContain("45");
    expect(short.problem).toContain("44");
    expect(checkRequestBudget(0, 0)).toEqual({ planned: 0, required: 0, remaining: 0, ok: true, problem: null });
  });

  it("refuses a plan with more than 90 requests", () => {
    expect(MAX_PLANNED_REQUESTS_PER_DAY).toBe(90);
    expect(checkRequestBudget(90, 100)).toEqual({ planned: 90, required: 100, remaining: 100, ok: true, problem: null });
    const tooMany = checkRequestBudget(91, 1000);
    expect(tooMany.ok).toBe(false);
    expect(tooMany.problem).toContain("90");

    expect(() => checkRequestBudget(-1, 5)).toThrow(RangeError);
    expect(() => checkRequestBudget(1.5, 5)).toThrow(RangeError);
    expect(() => checkRequestBudget(1, -1)).toThrow(RangeError);
    expect(() => requiredRequests(-1)).toThrow(RangeError);
  });
});
