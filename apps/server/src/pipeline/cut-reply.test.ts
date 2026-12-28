import { describe, expect, it } from "vitest";
import { isCutReply } from "./cut-reply.js";

describe("pipeline/cut-reply (G34)", () => {
  // The first 3 texts are the complete agent replies of T5, T6 and T21 of the live call of 2026-12-28.
  it.each([
    "That's not an order number from",
    "That's",
    "I'm sorry,",
    "Order 1042 is",
    "Here is the status:",
    "Order 1042 is still...",
    "Let me see\u2026",
    "Sure,",
    "Sure. Order 1042",
    'He said "yes',
  ])("%j is cut", (text) => {
    expect(isCutReply(text)).toBe(true);
  });

  it.each([
    "Order 1042 arrives tomorrow by 6 PM.",
    "It arrives at 6 p.m.",
    "Your total is 3.",
    "Which order do you mean?",
    "Good news!",
    'The status is "delivered."',
    "It is delivered. (Yesterday.)  ",
  ])("%j has a sentence end", (text) => {
    expect(isCutReply(text)).toBe(false);
  });

  it.each(["Sure", "sure thing", " Okay ", "You\u2019re welcome", "Goodbye", "Yes"])(
    "%j is a complete short reply",
    (text) => {
      expect(isCutReply(text)).toBe(false);
    },
  );

  it.each(["", "  \n"])("%j has no text, so it is not cut", (text) => {
    expect(isCutReply(text)).toBe(false);
  });
});
