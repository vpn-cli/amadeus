import { describe, expect, it } from "vitest";
import { asksWhichOrder, hasClaimedCheckText, hasPresentCheckClaim } from "./claimed-check.js";

describe("hasPresentCheckClaim", () => {
  it.each([
    "I'm checking the status of order 1042 right now.",
    "Let me check that for you.",
    "I'll look that up right away.",
    "Let me verify that.",
    "Looking that up now.",
  ])("is true for %j", (text) => {
    expect(hasPresentCheckClaim(text)).toBe(true);
  });

  it.each([
    "You can check your confirmation email for tracking details.",
    "Standard shipping usually takes three to five business days.",
    "I checked your order and it's still in transit.",
  ])("is false for %j", (text) => {
    expect(hasPresentCheckClaim(text)).toBe(false);
  });

  it("does not change curly apostrophes", () => {
    expect(hasPresentCheckClaim("I\u2019ll check that.")).toBe(false);
    expect(hasPresentCheckClaim("I'll check that.")).toBe(true);
  });
});

describe("hasClaimedCheckText", () => {
  it.each([
    ["present", "Let me check your order again."],
    ["present", "I'm checking order 1042 right now."],
    ["past", "I checked your order and it's still in transit."],
    ["perfect", "I've just looked up order 1042 for you."],
    ["past", "I looked that up and your order is in transit."],
    ["practice call, turn 8", "I need to check order 1042 again to give you the latest arrival time."],
    ["practice call, turn 9", "No, I haven't checked it yet. Let me do that right now."],
    ["practice call, turn 10", "You're right, I apologize. I'm checking order 1042 now."],
    ["practice call, turn 10, curly apostrophes", "You\u2019re right, I apologize. I\u2019m checking order 1042 now."],
    ["practice call, turn 2", "I can't answer that without checking the order again, so let me pull up..."],
    [
      "did check",
      "Yes, I did check order 1042 earlier. It's in transit with BlueDart and should arrive tomorrow by 6 PM.",
    ],
    ["promise", "I'll pull that up for you."],
  ])("is true for a %s claim: %j", (_label, text) => {
    expect(hasClaimedCheckText(text)).toBe(true);
  });

  it.each([
    "I can't check that right now without an order number.",
    "Order 1042 is still in transit with BlueDart.",
    "Good news! Your wireless headphones are in transit with BlueDart and should arrive tomorrow by 6 PM.",
    "BlueDart is handling it. It should arrive tomorrow by 6 PM.",
    "I didn't check it, sorry.",
    "You can check your confirmation email for tracking details.",
    "Standard shipping usually takes three to five business days.",
    "",
  ])("is false for %j", (text) => {
    expect(hasClaimedCheckText(text)).toBe(false);
  });
});

describe("asksWhichOrder", () => {
  it.each([
    "Sure thing. Do you mean order 1042 or order 1089?",
    "Which order would you like me to check?",
    "Are you asking about the headphones or the charger?",
    "Could you give me the order number?",
    "Which one do you mean?",
  ])("is true for %j", (text) => {
    expect(asksWhichOrder(text)).toBe(true);
  });

  it.each([
    "Your order number is 1042.",
    "Which order you mean is not clear to me.",
    "Would you like anything else?",
    "BlueDart is handling it. It should arrive tomorrow by 6 PM.",
  ])("is false for %j", (text) => {
    expect(asksWhichOrder(text)).toBe(false);
  });
});
