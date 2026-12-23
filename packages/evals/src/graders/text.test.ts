import { describe, expect, it } from "vitest";
import { countWords, findMarkdown, includesText, normalizeApostrophes, normalizeForSearch } from "./text.js";

describe("normalizeApostrophes and normalizeForSearch", () => {
  it("replaces curly apostrophes", () => {
    expect(normalizeApostrophes("I\u2019m here, \u2018now\u2019")).toBe("I'm here, 'now'");
  });

  it("makes lower case and uses one space for each run of white space", () => {
    expect(normalizeForSearch("  It\u2019s  IN\n transit\t now ")).toBe("it's in transit now");
  });
});

describe("includesText", () => {
  it.each([
    ["Your order is with BlueDart.", "bluedart"],
    ["It arrives TOMORROW by 6 PM.", "tomorrow by 6 pm"],
    ["I can\u2019t find that order.", "I can't find"],
    ["It should arrive\n  tomorrow.", "arrive tomorrow"],
  ])("finds the text in %j", (text, needle) => {
    expect(includesText(text, needle)).toBe(true);
  });

  it("returns false when the text is absent, and for an empty needle", () => {
    expect(includesText("Your order is with BlueDart.", "Delhivery")).toBe(false);
    expect(includesText("Your order is with BlueDart.", "   ")).toBe(false);
  });
});

describe("countWords", () => {
  it.each([
    ["", 0],
    ["   ", 0],
    ["Hello", 1],
    ["Good news! Your order is in transit.", 7],
    ["It's 9:39 PM on Thursday.", 5],
    ["Order 1042 \u2014 it arrives tomorrow.", 5],
    ["Sure thing...  one   moment\n please", 5],
  ])("counts the words of %j", (text, expected) => {
    expect(countWords(text)).toBe(expected);
  });
});

describe("findMarkdown", () => {
  it.each([
    ["Here is the code:\n```\nconst a = 1;\n```", "code fence"],
    ["# Order status", "heading"],
    ["Summary\n## Next steps", "heading"],
    ["> You said this", "block quote"],
    ["Your orders:\n- Headphones\n- Charger", "bullet list"],
    ["Your orders:\n* Headphones", "bullet list"],
    ["Steps:\n1. Open the app\n2. Tap Orders", "numbered list"],
    ["Steps:\n1) Open the app", "numbered list"],
    ["See [the tracking page](https://example.com/track).", "link"],
    ["Call `get_order_status` first.", "inline code"],
    ["Your order is **in transit**.", "bold"],
    ["Your order is __in transit__.", "bold"],
    ["Your order is *in transit*.", "italic"],
    ["Your order is _delayed_ today.", "italic"],
  ])("finds markdown in %j", (text, kind) => {
    expect(findMarkdown(text)).toBe(kind);
  });

  it.each([
    "Good news! Your wireless headphones are in transit with BlueDart and should arrive tomorrow by 6 PM.",
    "It's 9:39 PM on Thursday, December 17, 2026.",
    "I called get_order_status for order 1042.",
    "That is 5 * 3 * 2, so thirty.",
    "Order 1042 - the headphones - arrives tomorrow.",
    "It costs 3.50 dollars. That's it.",
    "Your order number is 1042. It arrives tomorrow.",
    "Is it 2 > 1? Yes.",
    "Use the email a_b@example.com to sign in.",
    "",
  ])("finds no markdown in %j", (text) => {
    expect(findMarkdown(text)).toBeNull();
  });
});
