import { describe, expect, it } from "vitest";
import { isBadPreToolAck } from "./pretool-ack.js";

// Same cases as spikes/groq-llm/pretool-ack.test.ts (G24).
describe("isBadPreToolAck (G24)", () => {
  it.each([
    "I can't answer that without checking the order again, so let me pull up...",
    "I can\u2019t say I checked.",
    "I cannot tell you yet.",
    "I'm unable to see that.",
    "I'm not able to answer yet.",
    "I am NOT   ABLE to say.",
    "Not without a check.",
    "I can't say I checked the order without calling the tool, so let me look that up.",
    "Let me call the function.",
  ])("returns true for %j", (text) => {
    expect(isBadPreToolAck(text)).toBe(true);
  });

  it.each([
    "",
    "Let me check that.",
    "Let me check that for you.",
    "I need to check the latest details for order 1042 to confirm the carrier.",
    "Tools are handy.",
    "It's functional.",
    "Unableness is not a word.",
    "I can tell you soon.",
  ])("returns false for %j", (text) => {
    expect(isBadPreToolAck(text)).toBe(false);
  });
});
