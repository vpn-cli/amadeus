import { describe, expect, it } from "vitest";
import {
  detectOrderIntent,
  extractOrderIdsFromUserText,
  formatKnownOrderIdsLine,
} from "./order-intent.js";

// G33: a turn that is only an order number. The first 2 cases are T4 and T5 of the live call of
// 2026-12-28 (session f18f2934).
describe("pipeline/order-intent bare order number (G33)", () => {
  const numbers: ReadonlyArray<readonly [text: string, id: string]> = [
    ["45101289.", "45101289"],
    ["451289.", "451289"],
    ["1042", "1042"],
    ["  1042  ", "1042"],
    ["#1042", "1042"],
    ["451289?", "451289"],
    ["451289!", "451289"],
    // Digit groups of rule G27.
    ["451 289.", "451289"],
    ["451-289", "451289"],
    ["1 0 8 9.", "1089"],
    // "Ten forty-two" for order 1042.
    ["10 42.", "1042"],
    // Short lead words.
    ["It's 451289.", "451289"],
    ["It\u2019s 451289.", "451289"],
    ["It is 1042.", "1042"],
    ["Number 1042.", "1042"],
    ["Yes, 451289.", "451289"],
    ["Yes. It's 451 289.", "451289"],
    ["No, 1042.", "1042"],
    ["Okay, the number is 1042.", "1042"],
    ["My order number is. 451289.", "451289"],
    ["Order. 451289.", "451289"],
  ];

  it.each(numbers)("%j is an order intent with the ID %s", (text, id) => {
    expect(extractOrderIdsFromUserText(text)).toEqual([id]);
    expect(detectOrderIntent(text)).toBe(true);
  });

  const otherTexts: readonly string[] = [
    // Fewer than 4 digits: a quantity, an age or a choice.
    "2.",
    "Yes, 35.",
    "It's 100.",
    "42",
    "1 0 4",
    // A group of more than 3 digits: rule G27 does not join the groups, and a part is a wrong ID.
    "4512 89.",
    "1042 1089",
    "555-123-4567",
    "98765 43210",
    "2025-12-28",
    // A number with other words is not only an order number.
    "I was born in 1985.",
    "It costs 1500 rupees.",
    "I have 1042 questions.",
    "Can you call me at 5551234?",
    "1042 is my house number.",
    // An amount, a time and a list of letters.
    "$1500",
    "1,500",
    "3:45",
    "10:30.",
    "KX4417",
    // No number.
    "Yes.",
    "It's",
    "Number",
    "",
  ];

  it.each(otherTexts)("%j gives no order ID and no order intent", (text) => {
    expect(extractOrderIdsFromUserText(text)).toEqual([]);
    expect(detectOrderIntent(text)).toBe(false);
  });

  it("does not match the 2 recorded eval turns that have a number after other words", () => {
    // A match would change the requests of 2 eval recordings (claimed-check-vague-request and
    // unknown-order-then-correct). Record these scenarios again before the rule accepts the words.
    for (const text of ["Oh, sorry. It's 1089.", "Sorry, I meant 1042."]) {
      expect(extractOrderIdsFromUserText(text)).toEqual([]);
      expect(detectOrderIntent(text)).toBe(false);
    }
  });

  it("puts the bare number into the known-order line", () => {
    expect(formatKnownOrderIdsLine(extractOrderIdsFromUserText("451289."))).toBe(
      "Order numbers mentioned in this call: 451289.",
    );
  });
});
