// Locked test of the verifier (run 20261228-2250-webcost, subtask S1).
// It tests the count of LLM requests with no usage report: parseCallCostBody, describeCallCost and CallCost.
// The worker copies this file into the work tree and does not change it.
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { describeCallCost, parseCallCostBody, type CallCostBody, type CallCostLine } from "./call-cost.js";
import { CallCost } from "./CallCost.js";
import { COST_KNOWN } from "./CallCost.fixtures.js";

const STT = 0;
const LLM = 1;
const TTS = 2;

/** COST_KNOWN with a patch on 1 line. */
function withLine(index: number, patch: Partial<CallCostLine>): CallCostBody {
  return { ...COST_KNOWN, lines: COST_KNOWN.lines.map((line, i) => (i === index ? { ...line, ...patch } : line)) };
}

/** COST_KNOWN as plain JSON data (as fetch gives it), with a change of 1 line. */
function jsonWithLine(index: number, change: (line: Record<string, unknown>) => void): unknown {
  const raw = JSON.parse(JSON.stringify(COST_KNOWN)) as { lines: Array<Record<string, unknown>> };
  change(raw.lines[index] as Record<string, unknown>);
  return raw;
}

function quantityOf(body: CallCostBody, index: number): string | undefined {
  return describeCallCost(body).lines[index]?.quantity;
}

function shownQuantities(body: CallCostBody): string[] {
  const { container } = render(<CallCost cost={body} />);
  return Array.from(container.querySelectorAll('[data-testid="call-cost-line-quantity"]')).map((el) => (el.textContent ?? "").trim());
}

afterEach(() => {
  cleanup();
});

describe("parseCallCostBody: llm_requests_without_usage (verifier, S1)", () => {
  it("keeps the count of each line", () => {
    const parsed = parseCallCostBody(
      jsonWithLine(LLM, (line) => {
        line.llm_requests_without_usage = 2;
      }),
    );
    expect(parsed?.lines.map((line) => line.llm_requests_without_usage)).toEqual([0, 2, 0]);
  });

  it.each([
    ["the STT line", STT],
    ["the LLM line", LLM],
    ["the TTS line", TTS],
  ])("gives null for the full body when %s has no such key", (_label, index) => {
    const raw = jsonWithLine(index, (line) => {
      delete line.llm_requests_without_usage;
    });
    expect(parseCallCostBody(raw)).toBeNull();
  });

  it.each<[string, unknown]>([
    ["a negative value", -1],
    ["a string", "1"],
    ["null", null],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
  ])("gives null and does not throw for %s", (_label, value) => {
    const raw = { ...COST_KNOWN, lines: [{ ...COST_KNOWN.lines[LLM], llm_requests_without_usage: value }] };
    expect(() => parseCallCostBody(raw)).not.toThrow();
    expect(parseCallCostBody(raw)).toBeNull();
  });
});

describe("describeCallCost: requests with no usage (verifier, S1)", () => {
  it.each<[number, number, string]>([
    [3, 0, "65 prompt tokens, 32 completion tokens, 3 requests"],
    [3, 1, "65 prompt tokens, 32 completion tokens, 3 requests, 1 with no usage"],
    [12, 3, "65 prompt tokens, 32 completion tokens, 12 requests, 3 with no usage"],
  ])("gives the text of an LLM line with %i requests and %i with no usage", (requests, withoutUsage, expected) => {
    expect(quantityOf(withLine(LLM, { llm_requests: requests, llm_requests_without_usage: withoutUsage }), LLM)).toBe(expected);
  });

  it("uses the singular words for 1 request of which 1 has no usage", () => {
    const body = withLine(LLM, { llm_prompt_tokens: 1, llm_completion_tokens: 1, llm_requests: 1, llm_requests_without_usage: 1 });
    expect(quantityOf(body, LLM)).toBe("1 prompt token, 1 completion token, 1 request, 1 with no usage");
  });

  it("does not show the count on an STT line or a TTS line", () => {
    expect(quantityOf(withLine(STT, { llm_requests_without_usage: 2 }), STT)).toBe("2.400 s of audio");
    expect(quantityOf(withLine(TTS, { llm_requests_without_usage: 2 }), TTS)).toBe("62 characters");
  });
});

describe("CallCost: requests with no usage (verifier, S1)", () => {
  it("shows the count in the usage text of the LLM row only", () => {
    expect(shownQuantities(withLine(LLM, { llm_requests_without_usage: 1 }))).toEqual([
      "2.400 s of audio",
      "65 prompt tokens, 32 completion tokens, 3 requests, 1 with no usage",
      "62 characters",
    ]);
  });

  it("shows the text of today when the count is 0", () => {
    expect(shownQuantities(COST_KNOWN)).toEqual([
      "2.400 s of audio",
      "65 prompt tokens, 32 completion tokens, 3 requests",
      "62 characters",
    ]);
  });
});
