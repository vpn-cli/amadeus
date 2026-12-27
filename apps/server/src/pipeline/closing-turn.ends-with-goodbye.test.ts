// Rule G32: the call can end only when the user text is only a goodbye of the user.
// Each clause must be closing text (a goodbye phrase of G28, a lead word or a courtesy tail),
// and the text must have a goodbye phrase. A clause with other words gives false.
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
    // Round 6: each clause is closing text (no limit of courtesy tails)
    "Thanks, bye",
    "Bye now",
    "Okay, bye now.",
    "Bye, thanks, thanks, thanks",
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
    // Closing text with no goodbye phrase is not a goodbye
    "Thanks",
    "Thank you so much",
    "Okay, thanks.",
    // Round 6: a clause with other content gives false, also before the goodbye
    "Tell me about your return policy. That's all.",
    "Where is order 1042? Thanks, bye.",
    "Cancel order 1042. Bye.",
    "Perfect, thanks for checking order 1089. Bye!",
    "Bye now, cancel my order",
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
    expect(detectClosingTurn("Tell me about your return policy. That's all.")).toBe(true);
    expect(detectClosingTurn("Cancel order 1042. Bye.")).toBe(true);
    expect(detectClosingTurn("Where is order 1042? Thanks, bye.")).toBe(false);
    expect(detectClosingTurn("Bye now")).toBe(true);
    expect(detectClosingTurn("Okay, that's all fine. Tell me about your return policy")).toBe(true);
    expect(detectClosingTurn("please take care of my refund")).toBe(true);
    expect(detectClosingTurn("I see you shipped it")).toBe(true);
    expect(detectClosingTurn("I don't want to say bye")).toBe(true);
    expect(detectClosingTurn("Have a   GREAT evening")).toBe(true);
    expect(detectClosingTurn("That\u2019s all")).toBe(true);
    expect(detectClosingTurn("Bye, where is my order?")).toBe(false);
    expect(detectClosingTurn("I live in Abbye")).toBe(false);
    expect(endsWithGoodbye("Okay, that's all fine. Tell me about your return policy")).toBe(false);
  });
});
