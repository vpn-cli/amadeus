import { describe, expect, it } from "vitest";
import {
  detectOrderIntent,
  extractOrderIdsFromUserText,
  formatKnownOrderIdsLine,
  mergeKnownOrderIds,
} from "./order-intent.js";

describe("detectOrderIntent (G20)", () => {
  const cases: ReadonlyArray<{
    readonly text: string;
    readonly expected: boolean;
  }> = [
    // Positive cases (including all S4 required positives)
    { text: "What's the status of order 1042?", expected: true },
    { text: "Can you check my order again?", expected: true },
    { text: "Where's my package?", expected: true },
    { text: "My order number is 1042", expected: true },
    { text: "When will my delivery arrive?", expected: true },
    { text: "Please track my parcel.", expected: true },
    { text: "Any update on my shipment ETA?", expected: true },
    { text: "ORDER #2099", expected: true },

    // Negative cases (including all S4 required negatives)
    { text: "What time is it right now?", expected: false },
    { text: "Thanks. That's all.", expected: false },
    { text: "I don't have time", expected: false },
    { text: "Hello.", expected: false },
    { text: "Can you check the weather?", expected: false },
    { text: "I already ordered lunch yesterday.", expected: false },
    { text: "Let me double checking that.", expected: false },
  ];

  it.each(cases)("returns $expected for $text", ({ text, expected }) => {
    expect(detectOrderIntent(text)).toBe(expected);
  });
});

describe("extractOrderIdsFromUserText & formatKnownOrderIdsLine (G20)", () => {
  it("extracts order digits from user finals and ignores non-order numbers", () => {
    expect(extractOrderIdsFromUserText("What's the status of order 1042?")).toEqual(["1042"]);
    expect(extractOrderIdsFromUserText("My order number is 1042")).toEqual(["1042"]);
    expect(extractOrderIdsFromUserText("Check order #451289 and order 1042 again.")).toEqual([
      "451289",
      "1042",
    ]);
    expect(extractOrderIdsFromUserText("Can you check my order from 2 days ago?")).toEqual([]);
    expect(extractOrderIdsFromUserText("It is 3:45 PM right now.")).toEqual([]);
  });

  it("formats the system prompt line only when at least one id is known", () => {
    expect(formatKnownOrderIdsLine([])).toBeNull();
    expect(formatKnownOrderIdsLine(["1042"])).toBe(
      "Order numbers mentioned in this call: 1042.",
    );
    expect(mergeKnownOrderIds(["1042"], ["2099", "1042"])).toEqual(["1042", "2099"]);
    expect(formatKnownOrderIdsLine(["1042", "2099"])).toBe(
      "Order numbers mentioned in this call: 1042, 2099.",
    );
  });
});
