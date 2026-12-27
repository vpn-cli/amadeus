// Rule G32: the call can end only when the user text ends with a closing phrase of G28.
// detectClosingTurn (G28, tool_choice) keeps its match anywhere in the text.
import { describe, expect, it } from "vitest";
import { detectClosingTurn, endsWithGoodbye } from "./closing-turn.js";

describe("endsWithGoodbye (G32)", () => {
  it.each([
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
  ])("'%s' ends with a goodbye", (text) => {
    expect(endsWithGoodbye(text)).toBe(true);
  });

  it.each([
    "Okay, that's all fine. Tell me about your return policy",
    "that's all fine, tell me about returns",
    "please take care of my refund",
    "I see you shipped it",
    "Bye for now, but where is my order?",
    "Okay, bye?",
    "What time is it",
    "Goodbye to my old address, ship it to the new one",
    "",
  ])("'%s' does not end with a goodbye", (text) => {
    expect(endsWithGoodbye(text)).toBe(false);
  });

  it("a closing phrase must be a full word at the end", () => {
    expect(endsWithGoodbye("Okay, bye")).toBe(true);
    expect(endsWithGoodbye("I want to stand by")).toBe(false);
    expect(endsWithGoodbye("I live in Abbye")).toBe(false);
    expect(endsWithGoodbye("rebye")).toBe(false);
  });

  it("detectClosingTurn still matches a closing phrase anywhere in the text (G28 unchanged)", () => {
    expect(detectClosingTurn("Okay, that's all fine. Tell me about your return policy")).toBe(true);
    expect(detectClosingTurn("please take care of my refund")).toBe(true);
    expect(detectClosingTurn("I see you shipped it")).toBe(true);
    expect(endsWithGoodbye("Okay, that's all fine. Tell me about your return policy")).toBe(false);
  });
});
