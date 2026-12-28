import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { CallCostBody } from "./call-cost.js";
import { CallCost } from "./CallCost.js";
import { COST_EMPTY, COST_KNOWN, COST_UNKNOWN } from "./CallCost.fixtures.js";

function show(cost: CallCostBody): HTMLElement {
  return render(<CallCost cost={cost} />).container;
}

function textOf(root: ParentNode, testId: string): string {
  const el = root.querySelector(`[data-testid="${testId}"]`);
  expect(el, testId).not.toBeNull();
  return (el?.textContent ?? "").trim();
}

/** The 4 cell texts of each call-cost-line row: stage, name, quantity and cost. */
function lineCells(root: ParentNode): string[][] {
  return Array.from(root.querySelectorAll('[data-testid="call-cost-line"]')).map((row) => [
    textOf(row, "call-cost-line-stage"),
    textOf(row, "call-cost-line-name"),
    textOf(row, "call-cost-line-quantity"),
    textOf(row, "call-cost-line-cost"),
  ]);
}

describe("CallCost", () => {
  afterEach(() => {
    cleanup();
  });

  it("shows the total, the cost for each minute and each line of COST_KNOWN", () => {
    const root = show(COST_KNOWN);
    const section = screen.getByRole("region", { name: "Call cost" });
    expect(section.getAttribute("data-testid")).toBe("call-cost");
    expect(section.getAttribute("data-total-known")).toBe("true");
    expect(within(section).getByRole("heading", { level: 3 }).textContent).toBe("Call cost");
    expect(within(section).getByText("Total cost").tagName).toBe("DT");
    expect(within(section).getByText("Cost for each minute").tagName).toBe("DT");
    expect(textOf(root, "call-cost-total")).toBe("0.002229 USD");
    expect(textOf(root, "call-cost-per-minute")).toBe("0.023259 USD");
    expect(root.querySelector('[data-testid="call-cost-empty"]')).toBeNull();
    const rows = Array.from(root.querySelectorAll('[data-testid="call-cost-line"]'));
    expect(rows.map((row) => row.getAttribute("data-stage"))).toEqual(["stt", "llm", "tts"]);
    expect(rows.map((row) => row.getAttribute("data-known"))).toEqual(["true", "true", "true"]);
    expect(lineCells(root)).toEqual([
      ["STT", "fake-stt", "2.400 s of audio", "0.000240 USD"],
      ["LLM", "fake-llm fake-qwen", "65 prompt tokens, 32 completion tokens, 3 requests", "0.000129 USD"],
      ["TTS", "fake-tts", "62 characters", "0.001860 USD"],
    ]);
  });

  it("shows each unknown price of COST_UNKNOWN in plain words", () => {
    const root = show(COST_UNKNOWN);
    expect(root.querySelector('[data-testid="call-cost"]')?.getAttribute("data-total-known")).toBe("false");
    expect(textOf(root, "call-cost-total")).toBe("unknown: no price for an adapter of this call");
    expect(textOf(root, "call-cost-per-minute")).toBe("unknown: the total is unknown");
    expect(
      Array.from(root.querySelectorAll('[data-testid="call-cost-line"]')).map((row) => row.getAttribute("data-known")),
    ).toEqual(["false", "false", "false"]);
    expect(lineCells(root)).toEqual([
      ["STT", "fake-stt", "2.400 s of audio", "unknown: no price for this adapter"],
      ["LLM", "fake-llm fake-qwen", "65 prompt tokens, 32 completion tokens, 3 requests", "unknown: no price for this adapter"],
      ["TTS", "fake-tts", "62 characters", "unknown: no price for this adapter"],
    ]);
    expect(root.textContent?.includes("no_price_entry")).toBe(false);
  });

  it("shows the empty line and no table for COST_EMPTY", () => {
    const root = show(COST_EMPTY);
    expect(textOf(root, "call-cost-total")).toBe("unknown: no usage is stored");
    expect(textOf(root, "call-cost-per-minute")).toBe("unknown: the total is unknown");
    expect(root.querySelector('[data-testid="call-cost-lines"]')).toBeNull();
    expect(root.querySelectorAll('[data-testid="call-cost-line"]')).toHaveLength(0);
    expect(textOf(root, "call-cost-empty")).toBe("No usage is stored for this call");
  });

  it("shows no amount of 0 USD for COST_EMPTY", () => {
    const root = show(COST_EMPTY);
    expect(root.querySelector('[data-testid="call-cost"]')?.getAttribute("data-total-known")).toBe("false");
    expect(root.textContent).not.toContain("0.000000 USD");
  });

  it("shows the count of LLM requests with no usage in the usage text of the LLM row", () => {
    const root = show({
      ...COST_KNOWN,
      lines: COST_KNOWN.lines.map((line) => (line.stage === "llm" ? { ...line, llm_requests_without_usage: 1 } : line)),
    });
    const row = root.querySelector('[data-testid="call-cost-line"][data-stage="llm"]');
    expect(row).not.toBeNull();
    expect(textOf(row!, "call-cost-line-quantity")).toBe(
      "65 prompt tokens, 32 completion tokens, 3 requests, 1 with no usage",
    );
  });

  it("shows an adapter that looks like HTML as text only", () => {
    const unsafe: CallCostBody = {
      ...COST_KNOWN,
      lines: [{ ...COST_KNOWN.lines[0]!, adapter: "<img src=x onerror=alert(1)>" }],
    };
    const root = show(unsafe);
    expect(textOf(root, "call-cost-line-name")).toBe("<img src=x onerror=alert(1)>");
    expect(document.querySelectorAll("img")).toHaveLength(0);
  });
});
