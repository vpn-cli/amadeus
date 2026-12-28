// Locked test of the verifier (run 20261228-2250-webcost, subtask S5).
// It tests the DOM contract of SavedCallCost in the plan: the states idle, ready and none.
// The worker copies this file into the work tree and does not change it.
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { CallCostState } from "../call/controller.js";
import { CallCost } from "./CallCost.js";
import { COST_EMPTY, COST_KNOWN, COST_UNKNOWN } from "./CallCost.fixtures.js";
import type { CallCostBody } from "./call-cost.js";
import { SavedCallCost } from "./SavedCallCost.js";
import { panel } from "./ui.js";

const NONE_TEXT = "No cost is available for this call";

function show(state: CallCostState): HTMLElement {
  return render(<SavedCallCost state={state} />).container;
}

function all(root: ParentNode, testId: string): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`));
}

function one(root: ParentNode, testId: string): HTMLElement {
  const found = all(root, testId);
  expect(found, `exactly 1 element with data-testid ${testId}`).toHaveLength(1);
  return found[0] as HTMLElement;
}

function text(el: Element): string {
  return (el.textContent ?? "").trim();
}

function classesOf(el: Element): string[] {
  return el.className.split(/\s+/).filter((name) => name !== "");
}

/** The outer element: the only child of the container, full width, the shared panel, the padding p-5. */
function expectOuter(root: HTMLElement, state: string): HTMLElement {
  const outer = one(root, "saved-call-cost");
  expect(root.children).toHaveLength(1);
  expect(root.firstElementChild).toBe(outer);
  expect(outer.getAttribute("data-cost-state")).toBe(state);
  expect(classesOf(outer)).toEqual(expect.arrayContaining([...panel.split(" "), "w-full", "p-5"]));
  return outer;
}

afterEach(() => {
  cleanup();
});

describe("SavedCallCost (verifier, S5)", () => {
  it("shows nothing in the state idle", () => {
    const root = show({ kind: "idle" });
    expect(root.childNodes).toHaveLength(0);
  });

  it.each<[string, CallCostBody, string, string]>([
    ["a known total", COST_KNOWN, "0.002229 USD", "0.023259 USD"],
    ["an unknown total", COST_UNKNOWN, "unknown: no price for an adapter of this call", "unknown: the total is unknown"],
    ["a call with no usage", COST_EMPTY, "unknown: no usage is stored", "unknown: the total is unknown"],
  ])("shows CallCost with %s in the panel", (_label, cost, total, perMinute) => {
    const root = show({ kind: "ready", cost });
    const outer = expectOuter(root, "ready");
    expect(text(one(outer, "call-cost-total"))).toBe(total);
    expect(text(one(outer, "call-cost-per-minute"))).toBe(perMinute);
    expect(all(outer, "saved-call-cost-none")).toHaveLength(0);
    // The markup of CallCost has no change.
    const plain = render(<CallCost cost={cost} />).container;
    expect(one(outer, "call-cost").outerHTML).toBe(one(plain, "call-cost").outerHTML);
  });

  it.each([
    ["an unknown total", COST_UNKNOWN],
    ["a call with no usage", COST_EMPTY],
  ])("shows no amount for %s", (_label, cost) => {
    const shown = text(show({ kind: "ready", cost }));
    expect(shown).not.toContain("0.000000 USD");
    expect(shown).not.toMatch(/\d\s*USD/);
  });

  it("shows one quiet line and no cost in the state none, with no alert", () => {
    const root = show({ kind: "none" });
    const outer = expectOuter(root, "none");
    const line = one(outer, "saved-call-cost-none");
    expect(line.tagName).toBe("P");
    expect(text(line)).toBe(NONE_TEXT);
    expect(text(outer)).toBe(NONE_TEXT);
    expect(classesOf(line)).toEqual(
      expect.arrayContaining(["rounded-md", "border", "border-line", "px-4", "py-2", "text-xs", "text-muted"]),
    );
    expect(all(root, "call-cost")).toHaveLength(0);
    expect(root.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });

  it("shows an adapter and a model that look like HTML as text only", () => {
    const adapter = "<img src=x onerror=alert(1)>";
    const cost: CallCostBody = { ...COST_KNOWN, lines: [{ ...COST_KNOWN.lines[1]!, adapter, model: "<b>m</b>" }] };
    const root = show({ kind: "ready", cost });
    expect(text(one(root, "call-cost-line-name"))).toBe(`${adapter} <b>m</b>`);
    expect(document.querySelectorAll("img")).toHaveLength(0);
    expect(root.querySelectorAll("b")).toHaveLength(0);
  });
});
