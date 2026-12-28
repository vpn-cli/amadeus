// Locked test of the verifier (run 20261228-1747-inspsum, subtask S2).
// It tests the DOM contract of CallCost in the plan, with the 3 fixtures.
// The worker copies this file into the work tree and does not change it.
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { CallCostBody } from "./call-cost.js";
import { CallCost } from "./CallCost.js";
import { COST_EMPTY, COST_KNOWN, COST_UNKNOWN } from "./CallCost.fixtures.js";

const UNSAFE_ADAPTER = "<img src=x onerror=alert(1)>";

function renderCost(cost: CallCostBody): HTMLElement {
  return render(<CallCost cost={cost} />).container;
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

/** The cells of each call-cost-line row: [stage, name, quantity, cost]. */
function rows(root: ParentNode): string[][] {
  return all(root, "call-cost-line").map((row) => [
    text(one(row, "call-cost-line-stage")),
    text(one(row, "call-cost-line-name")),
    text(one(row, "call-cost-line-quantity")),
    text(one(row, "call-cost-line-cost")),
  ]);
}

/**
 * The first ancestor of the value element whose text has the label. It must not hold a line of the
 * table: thus one element shows the label and the value, and no adapter name (evals E1 and E2).
 */
function expectLabelBox(section: HTMLElement, valueTestId: string, label: string): void {
  const value = one(section, valueTestId);
  let box: HTMLElement | null = value;
  while (box !== null && box !== section && !text(box).includes(label)) {
    box = box.parentElement;
  }
  expect(box, `an ancestor of ${valueTestId} with the label ${label}`).not.toBeNull();
  expect(box, `the label ${label} and ${valueTestId} have a box below the section`).not.toBe(section);
  expect(all(box as HTMLElement, "call-cost-line"), `the box of ${label} holds no line`).toHaveLength(0);
}

describe("CallCost (verifier: DOM contract of the plan, S2)", () => {
  afterEach(() => {
    cleanup();
  });

  it("shows the section, the heading, the total, the cost for each minute and the 3 rows of COST_KNOWN", () => {
    const root = renderCost(COST_KNOWN);
    const section = one(root, "call-cost");
    expect(section.tagName).toBe("SECTION");
    expect(section.getAttribute("data-total-known")).toBe("true");
    expect(section.getAttribute("aria-labelledby")).toBe("call-cost-heading");
    const heading = section.querySelector("#call-cost-heading");
    expect(heading?.tagName).toBe("H3");
    expect(text(heading as Element)).toBe("Call cost");

    expect(text(section)).toContain("Total cost");
    expect(text(section)).toContain("Cost for each minute");
    expect(text(one(section, "call-cost-total"))).toBe("0.002229 USD");
    expect(text(one(section, "call-cost-per-minute"))).toBe("0.023259 USD");
    expectLabelBox(section, "call-cost-total", "Total cost");
    expectLabelBox(section, "call-cost-per-minute", "Cost for each minute");

    const table = one(section, "call-cost-lines");
    expect(table.tagName).toBe("TABLE");
    expect(all(section, "call-cost-empty")).toHaveLength(0);
    const lines = all(table, "call-cost-line");
    expect(lines.map((row) => row.tagName)).toEqual(["TR", "TR", "TR"]);
    expect(lines.map((row) => row.getAttribute("data-stage"))).toEqual(["stt", "llm", "tts"]);
    expect(lines.map((row) => row.getAttribute("data-known"))).toEqual(["true", "true", "true"]);
    expect(rows(section)).toEqual([
      ["STT", "fake-stt", "2.400 s of audio", "0.000240 USD"],
      ["LLM", "fake-llm fake-qwen", "65 prompt tokens, 32 completion tokens, 3 requests", "0.000129 USD"],
      ["TTS", "fake-tts", "62 characters", "0.001860 USD"],
    ]);
  });

  it("shows the unknown prices of COST_UNKNOWN in plain words", () => {
    const root = renderCost(COST_UNKNOWN);
    const section = one(root, "call-cost");
    expect(section.getAttribute("data-total-known")).toBe("false");
    expect(text(one(section, "call-cost-total"))).toBe("unknown: no price for an adapter of this call");
    expect(text(one(section, "call-cost-per-minute"))).toBe("unknown: the total is unknown");
    expectLabelBox(section, "call-cost-total", "Total cost");
    expectLabelBox(section, "call-cost-per-minute", "Cost for each minute");
    expect(all(section, "call-cost-line").map((row) => row.getAttribute("data-known"))).toEqual(["false", "false", "false"]);
    expect(rows(section)).toEqual([
      ["STT", "fake-stt", "2.400 s of audio", "unknown: no price for this adapter"],
      ["LLM", "fake-llm fake-qwen", "65 prompt tokens, 32 completion tokens, 3 requests", "unknown: no price for this adapter"],
      ["TTS", "fake-tts", "62 characters", "unknown: no price for this adapter"],
    ]);
    const shown = text(section);
    for (const code of ["no_price_entry", "price_not_confirmed", "total_usd", "usd_per_minute", "cost_usd", "unknown_reason", "NaN", "undefined", "Infinity", "[object Object]"]) {
      expect(shown.includes(code), code).toBe(false);
    }
  });

  it("shows the empty line and no table for COST_EMPTY", () => {
    const root = renderCost(COST_EMPTY);
    const section = one(root, "call-cost");
    expect(section.getAttribute("data-total-known")).toBe("false");
    expect(text(one(section, "call-cost-total"))).toBe("unknown: no usage is stored");
    expect(text(one(section, "call-cost-per-minute"))).toBe("unknown: the total is unknown");
    expect(all(section, "call-cost-lines")).toHaveLength(0);
    expect(all(section, "call-cost-line")).toHaveLength(0);
    const empty = one(section, "call-cost-empty");
    expect(empty.tagName).toBe("P");
    expect(text(empty)).toBe("No usage is stored for this call");
  });

  it("shows an adapter and a model that look like HTML as text only", () => {
    const unsafe: CallCostBody = {
      ...COST_KNOWN,
      lines: [{ ...COST_KNOWN.lines[1]!, adapter: UNSAFE_ADAPTER, model: "<b>m</b>" }],
    };
    const root = renderCost(unsafe);
    expect(text(one(root, "call-cost-line-name"))).toBe(`${UNSAFE_ADAPTER} <b>m</b>`);
    expect(document.querySelectorAll("img")).toHaveLength(0);
    expect(root.querySelectorAll("b")).toHaveLength(0);
  });
});
