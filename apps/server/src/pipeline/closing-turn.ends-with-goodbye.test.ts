// Rule G32: the call can end only when the user text ends with a goodbye of the user.
// The closing phrase of G28 must start its own clause and end the text (a short courtesy tail is permitted).
// detectClosingTurn (G28, tool_choice) keeps its match anywhere in the text.
import { describe, expect, it } from "vitest";
import { GOODBYE_ONLY_PHRASES, detectClosingTurn, endsWithGoodbye, isGoodbyeOnly } from "./closing-turn.js";

describe("endsWithGoodbye (G32)", () => {
  it.each([
    // Round 2 examples
    "Okay. Bye bye. Bye.",
    "Thanks, that's all.",
    "Thanks, that\u2019s all.",
    "Have a nice day",
    "Okay, goodbye!",
    "Good   bye",
    "That is all",
    "Alright, see you.",
    "Take care",
    "Thanks so much, have a great weekend.",
    "Okay, bye",
    // Lead words in the clause of the phrase
    "okay thanks bye",
    "Thank you bye bye",
    "So that's all",
    "Yeah that will be all",
    "Perfect, all right, goodbye",
    "All right take care",
    "Bye-bye.",
    // Courtesy tails after the phrase
    "That's all, thanks",
    "See you later",
    "Bye for now",
    "That will be all, thank you so much.",
    "Okay bye then",
    "Take care. Thanks.",
    "That's all, thank you, bye.",
    "Goodbye \u2014 thanks",
    // C1: bye now (a goodbye-only phrase of G30)
    "Bye now",
    "Okay, bye now.",
  ])("'%s' ends with a goodbye", (text) => {
    expect(endsWithGoodbye(text)).toBe(true);
  });

  it.each([
    // Round 2 examples
    "Okay, that's all fine. Tell me about your return policy",
    "that's all fine, tell me about returns",
    "please take care of my refund",
    "I see you shipped it",
    "Bye for now, but where is my order?",
    "Okay, bye?",
    "What time is it",
    "Goodbye to my old address, ship it to the new one",
    "",
    // Negation and lead-ins (STT often drops the question mark)
    "Wait, I'm not ready to say goodbye",
    "Can I ask one more thing before I say bye",
    "I don't want to say bye",
    "I said goodbye to the courier",
    "He told me to take care",
    "I want to see you",
    "Not ready for goodbye",
    "After that's all, ship it",
    // A tail alone, or more than 2 tails, is not a goodbye
    "Thanks",
    "Thank you so much",
    "Bye, thanks, thanks, thanks",
  ])("'%s' does not end with a goodbye", (text) => {
    expect(endsWithGoodbye(text)).toBe(false);
  });

  it("a closing phrase must be full words at the end", () => {
    expect(endsWithGoodbye("I want to stand by")).toBe(false);
    expect(endsWithGoodbye("I live in Abbye")).toBe(false);
    expect(endsWithGoodbye("rebye")).toBe(false);
  });

  it("each goodbye-only phrase of G30 also ends with a goodbye, so the 2 lists cannot drift (C1)", () => {
    expect(GOODBYE_ONLY_PHRASES.length).toBeGreaterThan(0);
    for (const phrase of GOODBYE_ONLY_PHRASES) {
      expect(isGoodbyeOnly(phrase), phrase).toBe(true);
      expect(endsWithGoodbye(phrase), phrase).toBe(true);
    }
  });

  it("detectClosingTurn still matches a closing phrase anywhere in the text (G28 unchanged)", () => {
    expect(detectClosingTurn("Okay, that's all fine. Tell me about your return policy")).toBe(true);
    expect(detectClosingTurn("please take care of my refund")).toBe(true);
    expect(detectClosingTurn("I see you shipped it")).toBe(true);
    expect(detectClosingTurn("I don't want to say bye")).toBe(true);
    expect(detectClosingTurn("Have a   GREAT evening")).toBe(true);
    expect(detectClosingTurn("Bye now")).toBe(true);
    expect(detectClosingTurn("That\u2019s all")).toBe(true);
    expect(detectClosingTurn("Bye, where is my order?")).toBe(false);
    expect(detectClosingTurn("I live in Abbye")).toBe(false);
    expect(endsWithGoodbye("Okay, that's all fine. Tell me about your return policy")).toBe(false);
  });
});
