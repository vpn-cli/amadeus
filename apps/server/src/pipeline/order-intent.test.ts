import { describe, expect, it } from "vitest";
import {
  detectOrderIntent,
  extractOrderIdsFromUserText,
  formatKnownOrderIdsLine,
  mergeKnownOrderIds,
} from "./order-intent.js";

describe("pipeline/order-intent (G20)", () => {
  const cases: ReadonlyArray<{
    readonly text: string;
    readonly expected: boolean;
  }> = [
    // Positive cases (S4)
    { text: "What's the status of order 1042?", expected: true },
    { text: "Can you check my order again?", expected: true },
    { text: "Where's my package?", expected: true },
    { text: "My order number is 1042", expected: true },
    { text: "When will my delivery arrive?", expected: true },
    { text: "Please track my parcel.", expected: true },
    { text: "Any update on my shipment ETA?", expected: true },
    { text: "ORDER #2099", expected: true },

    // Negative cases (S4)
    { text: "What time is it right now?", expected: false },
    { text: "Thanks. That's all.", expected: false },
    { text: "I don't have time", expected: false },
    { text: "Hello.", expected: false },
    { text: "Can you check the weather?", expected: false },
    { text: "I already ordered lunch yesterday.", expected: false },
    { text: "Let me double checking that.", expected: false },
  ];

  it.each(cases)("detectOrderIntent($text) -> $expected", ({ text, expected }) => {
    expect(detectOrderIntent(text)).toBe(expected);
  });

  it("extracts order digits from user finals and ignores non-order numbers", () => {
    expect(extractOrderIdsFromUserText("What's the status of order 1042?")).toEqual([
      "1042",
    ]);
    expect(extractOrderIdsFromUserText("My order number is 1042")).toEqual([
      "1042",
    ]);
    expect(
      extractOrderIdsFromUserText("Check order #451289 and order 1042 again."),
    ).toEqual(["451289", "1042"]);
    expect(
      extractOrderIdsFromUserText("Can you check my order from 2 days ago?"),
    ).toEqual([]);
    expect(extractOrderIdsFromUserText("It is 3:45 PM right now.")).toEqual([]);
  });

  it("merges known order ids in order and formats the prompt line only when non-empty", () => {
    expect(formatKnownOrderIdsLine([])).toBeNull();
    expect(formatKnownOrderIdsLine(["1042"])).toBe(
      "Order numbers mentioned in this call: 1042.",
    );
    expect(mergeKnownOrderIds(["1042"], ["2099", "1042", " "])).toEqual([
      "1042",
      "2099",
    ]);
    expect(formatKnownOrderIdsLine(["1042", "2099"])).toBe(
      "Order numbers mentioned in this call: 1042, 2099.",
    );
  });
});

describe("pipeline/order-intent digit groups (G27)", () => {
  const cases: ReadonlyArray<{
    readonly text: string;
    readonly expected: readonly string[];
  }> = [
    { text: "Check order 451 289, please.", expected: ["451289"] },
    { text: "My order is 1 0 8 9. Has it been delivered?", expected: ["1089"] },
    { text: "check order 1 0 4 2", expected: ["1042"] },
    { text: "order 451-289", expected: ["451289"] },
    { text: "order 10 42", expected: ["1042"] },
    { text: "Where is order 1042 2 days late", expected: ["1042"] },
    { text: "order 1042 1089", expected: ["1042"] },
    {
      text: "Check order #451289 and order 1042 again.",
      expected: ["451289", "1042"],
    },
  ];

  it.each(cases)("extractOrderIdsFromUserText($text) -> $expected", ({ text, expected }) => {
    expect(extractOrderIdsFromUserText(text)).toEqual(expected);
  });

  it("removes a duplicate of a joined ID and keeps the sequence", () => {
    expect(
      extractOrderIdsFromUserText("order 451 289, and again order 451289, then order 1042"),
    ).toEqual(["451289", "1042"]);
  });

  it("formats the hint line with the joined ID", () => {
    expect(
      formatKnownOrderIdsLine(extractOrderIdsFromUserText("Check order 451 289, please.")),
    ).toBe("Order numbers mentioned in this call: 451289.");
  });
});
