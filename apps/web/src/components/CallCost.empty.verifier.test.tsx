// Locked test of the verifier (run 20261228-2250-webcost, subtask S2).
// It tests a cost body with no line: the total is unknown, and no amount shows.
// The worker copies this file into the work tree and does not change it.
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { describeCallCost, formatUsd, parseCallCostBody, type CallCostBody } from "./call-cost.js";
import { CallCost } from "./CallCost.js";
import { COST_EMPTY, COST_KNOWN, COST_UNKNOWN } from "./CallCost.fixtures.js";

const EMPTY_VIEW = {
  total: "unknown: no usage is stored",
  totalKnown: false,
  perMinute: "unknown: the total is unknown",
  lines: [],
};

/** COST_KNOWN with 1 free line, a total of 0 and a cost for each minute of 0. */
const COST_FREE: CallCostBody = {
  ...COST_KNOWN,
  total_usd: 0,
  usd_per_minute: 0,
  lines: [{ ...COST_KNOWN.lines[0]!, cost_usd: 0 }],
};

function show(cost: CallCostBody): HTMLElement {
  return render(<CallCost cost={cost} />).container;
}

function one(root: ParentNode, testId: string): HTMLElement {
  const found = Array.from(root.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`));
  expect(found, `exactly 1 element with data-testid ${testId}`).toHaveLength(1);
  return found[0] as HTMLElement;
}

function text(el: Element): string {
  return (el.textContent ?? "").trim();
}

afterEach(() => {
  cleanup();
});

describe("describeCallCost: a body with no line (verifier, S2)", () => {
  it.each<[string, Partial<CallCostBody>]>([
    ["a total of 0 and a cost for each minute of 0 (the body of the server)", {}],
    ["a null cost for each minute and no end time", { usd_per_minute: null, call_duration_ms: null }],
    ["a null total", { total_usd: null, usd_per_minute: null }],
    ["a total above 0", { total_usd: 0.5, usd_per_minute: 0.1 }],
  ])("gives exactly the unknown view for %s", (_label, patch) => {
    expect(describeCallCost({ ...COST_EMPTY, ...patch })).toStrictEqual(EMPTY_VIEW);
  });

  it("gives the same view for the parsed body of the server", () => {
    const parsed = parseCallCostBody(JSON.parse(JSON.stringify(COST_EMPTY)) as unknown);
    expect(parsed).toEqual(COST_EMPTY);
    expect(describeCallCost(parsed as CallCostBody)).toStrictEqual(EMPTY_VIEW);
  });

  it("keeps formatUsd(0) and a known total of 0 for a body with 1 line", () => {
    expect(formatUsd(0)).toBe("0.000000 USD");
    const view = describeCallCost(COST_FREE);
    expect(view.total).toBe("0.000000 USD");
    expect(view.totalKnown).toBe(true);
    expect(view.perMinute).toBe("0.000000 USD");
    expect(view.lines).toHaveLength(1);
  });
});

describe("CallCost: a body with no line (verifier, S2)", () => {
  it("shows the unknown total and no amount, and keeps the line of no usage", () => {
    const root = show(COST_EMPTY);
    expect(one(root, "call-cost").getAttribute("data-total-known")).toBe("false");
    expect(text(one(root, "call-cost-total"))).toBe("unknown: no usage is stored");
    expect(text(one(root, "call-cost-per-minute"))).toBe("unknown: the total is unknown");
    expect(text(one(root, "call-cost-empty"))).toBe("No usage is stored for this call");
    expect(root.querySelectorAll('[data-testid="call-cost-lines"]')).toHaveLength(0);
    expect(root.textContent).not.toContain("0.000000 USD");
    expect(root.textContent).not.toMatch(/\d\s*USD/);
  });

  it("gives the 2 values the look of an unknown value, not of an amount", () => {
    const classesOf = (cost: CallCostBody): string[] => {
      const root = show(cost);
      return ["call-cost-total", "call-cost-per-minute"].map((id) => one(root, id).className);
    };
    const unknown = classesOf(COST_UNKNOWN);
    const known = classesOf(COST_KNOWN);
    expect(known).not.toEqual(unknown);
    expect(classesOf(COST_EMPTY)).toEqual(unknown);
    expect(classesOf(COST_FREE)).toEqual(known);
  });

  it("shows a known total of 0 for a call with 1 free line", () => {
    const root = show(COST_FREE);
    expect(one(root, "call-cost").getAttribute("data-total-known")).toBe("true");
    expect(text(one(root, "call-cost-total"))).toBe("0.000000 USD");
    expect(text(one(root, "call-cost-per-minute"))).toBe("0.000000 USD");
    expect(root.querySelectorAll('[data-testid="call-cost-empty"]')).toHaveLength(0);
  });
});
