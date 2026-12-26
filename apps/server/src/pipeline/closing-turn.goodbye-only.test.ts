// Locked test of the verifier (run 20261227-0135-promptfix, subtask S2). Do not change it.
// A goodbye-only turn: the final transcript is only a goodbye phrase of a closed list.
import { describe, expect, it } from "vitest";
import { GOODBYE_ONLY_PHRASES, isGoodbyeOnly } from "./closing-turn.js";

describe("GOODBYE_ONLY_PHRASES", () => {
  it("is the closed list of 18 phrases in this order", () => {
    expect(GOODBYE_ONLY_PHRASES).toEqual([
      "bye",
      "bye bye",
      "bye now",
      "bye for now",
      "bye thanks",
      "bye thank you",
      "goodbye",
      "good bye",
      "ok bye",
      "okay bye",
      "ok goodbye",
      "okay goodbye",
      "thanks bye",
      "thanks bye bye",
      "thanks goodbye",
      "thank you bye",
      "thank you bye bye",
      "thank you goodbye",
    ]);
  });
});

describe("isGoodbyeOnly", () => {
  it.each([
    "Bye.",
    "bye",
    "BYE!",
    "Bye bye.",
    "Bye-bye!",
    "Goodbye.",
    "Good-bye!",
    "Thanks, bye!",
    "Thank you, goodbye.",
    "Okay, bye.",
    "OK bye",
    "Bye for now.",
    "  bye  ",
    "Bye, thanks.",
  ])("is true for %j", (text) => {
    expect(isGoodbyeOnly(text)).toBe(true);
  });

  it.each([
    "",
    "   ",
    "Bye?",
    "Goodbye?",
    "Great, thanks. That's all, bye!",
    "Perfect, thanks for checking order 1089. Bye!",
    "Bye for now, but where is order 1089?",
    "I want to buy a keyboard.",
    "Bye bye bye.",
    "That's all.",
    "See you.",
  ])("is false for %j", (text) => {
    expect(isGoodbyeOnly(text)).toBe(false);
  });
});
