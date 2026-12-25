import { describe, expect, it } from "vitest";
import { G16bLookahead } from "./lookahead.js";
import {
  classifyLeadInStart,
  isShortReaction,
  type LeadInStart,
  REACTION_MAX_WORDS,
} from "./pretool-lead-in.js";

describe("G16bLookahead (DESIGN §3.2)", () => {
  it("holds sentence 1 until the next non-whitespace content delta arrives", () => {
    const lookahead = new G16bLookahead();

    expect(lookahead.pushToken("Your order 1042 has shipped.")).toEqual([]);
    expect(lookahead.pushToken(" ")).toEqual([]);
    expect(lookahead.hasReleasedReply).toBe(false);

    // Next content token releases held sentence 1 immediately.
    expect(lookahead.pushToken("It")).toEqual([
      "Your order 1042 has shipped.",
    ]);
    expect(lookahead.hasReleasedReply).toBe(true);

    // Subsequent sentences release immediately once reply path is active.
    expect(lookahead.pushToken(" arrives tomorrow. Need")).toEqual([
      "It arrives tomorrow.",
    ]);
    expect(lookahead.finish()).toEqual(["Need"]);
  });

  it("turns held completed sentence (plus optional whitespace) into preToolText on tool_call", () => {
    const lookahead = new G16bLookahead();

    expect(lookahead.pushToken("Sure, let me check that. ")).toEqual([]);
    // Pure trailing whitespace must not release held sentence prematurely.
    expect(lookahead.pushToken("  ")).toEqual([]);
    expect(lookahead.hasReleasedReply).toBe(false);

    expect(lookahead.onToolCall()).toEqual({
      preToolText: "Sure, let me check that.",
      alreadyReleased: false,
    });
    expect(lookahead.hasReleasedReply).toBe(false);
    expect(lookahead.finish()).toEqual([]);
  });

  it("turns buffered partial tail without a sentence end into preToolText on tool_call", () => {
    const lookahead = new G16bLookahead();

    expect(lookahead.pushToken("Checking now, ")).toEqual([]);
    expect(lookahead.pushToken("one second")).toEqual([]);
    expect(lookahead.onToolCall()).toEqual({
      preToolText: "Checking now, one second",
      alreadyReleased: false,
    });
  });

  it("releases a single-sentence reply cleanly on finish", () => {
    const lookahead = new G16bLookahead();

    expect(lookahead.pushToken("Today is Tuesday.")).toEqual([]);
    expect(lookahead.finish()).toEqual(["Today is Tuesday."]);
    expect(lookahead.hasReleasedReply).toBe(true);
  });

  it("reports alreadyReleased when a late tool_call arrives after reply text", () => {
    const lookahead = new G16bLookahead();

    expect(lookahead.pushToken("First sentence. Second")).toEqual([]);
    expect(lookahead.pushToken(" part.")).toEqual(["First sentence."]);
    expect(lookahead.onToolCall()).toEqual({
      preToolText: "",
      alreadyReleased: true,
    });
  });
});

describe("pretool-lead-in helpers (G29)", () => {
  it("counts a reaction of 1 to REACTION_MAX_WORDS words as short", () => {
    expect(REACTION_MAX_WORDS).toBe(4);
    expect(isShortReaction("Sure!")).toBe(true);
    expect(isShortReaction("No worries at all!")).toBe(true);
    expect(isShortReaction("Good news, your order!")).toBe(true);
    expect(isShortReaction("Your order has shipped today.")).toBe(false);
    expect(isShortReaction("   ")).toBe(false);
  });

  it.each<[string, LeadInStart]>([
    ["Let me pull", "lead_in"],
    ["I'll check", "lead_in"],
    ["Checking.", "lead_in"],
    ["Let me", "undecided"],
    ["Le", "undecided"],
    ["Just a", "undecided"],
    ["", "undecided"],
    ["Your order", "reply"],
    ["Letters are", "reply"],
    ["One section", "reply"],
    ["Just a quick", "reply"],
  ])("classifyLeadInStart(%j) gives %j", (text, expected) => {
    expect(classifyLeadInStart(text)).toBe(expected);
  });

  it("reads curly apostrophes, white space at the start and upper case like the plain form", () => {
    expect(classifyLeadInStart("I\u2019ll check")).toBe("lead_in");
    expect(classifyLeadInStart(" \n Hold on,")).toBe("lead_in");
    expect(classifyLeadInStart("ONE SEC.")).toBe("lead_in");
    expect(classifyLeadInStart("One second")).toBe("undecided");
    expect(classifyLeadInStart("I'llx")).toBe("reply");
  });
});

describe("G16bLookahead lead-in hold (G29)", () => {
  function pushEach(lookahead: G16bLookahead, tokens: readonly string[]): string[][] {
    return tokens.map((token) => lookahead.pushToken(token));
  }

  function noReleases(count: number): string[][] {
    return Array.from({ length: count }, () => []);
  }

  it("T1: holds a 4-word reaction and the lead-in sentence for the tool call", () => {
    const tokens = ["No", " worries", " at", " all", "!", " Let", " me", " pull", " that", " up", " for", " you", " right", " now", ".", "\n\n"];
    const lookahead = new G16bLookahead();
    expect(pushEach(lookahead, tokens)).toEqual(noReleases(tokens.length));
    expect(lookahead.onToolCall()).toEqual({
      preToolText: "No worries at all! Let me pull that up for you right now.",
      alreadyReleased: false,
    });
  });

  it("T2: holds a 2-word reaction and the lead-in sentence for the tool call", () => {
    const tokens = ["Sure", " thing", "!", " Let", " me", " pull", " up", " the", " latest", " status", " for", " you", ".", "\n\n"];
    const lookahead = new G16bLookahead();
    expect(pushEach(lookahead, tokens)).toEqual(noReleases(tokens.length));
    expect(lookahead.onToolCall()).toEqual({
      preToolText: "Sure thing! Let me pull up the latest status for you.",
      alreadyReleased: false,
    });
  });

  it("T3: holds the reaction and the lead-in sentence for the tool call", () => {
    const tokens = ["No", " worries", "!", " Let", " me", " pull", " that", " up", " for", " you", ".", "\n\n"];
    const lookahead = new G16bLookahead();
    expect(pushEach(lookahead, tokens)).toEqual(noReleases(tokens.length));
    expect(lookahead.hasReleasedReply).toBe(false);
    expect(lookahead.onToolCall()).toEqual({
      preToolText: "No worries! Let me pull that up for you.",
      alreadyReleased: false,
    });
  });

  it("T4: releases a reaction before a reply sentence at the same delta as G16b", () => {
    const tokens = ["Good", " news", "!", " Your", " order", " shipped", "."];
    const lookahead = new G16bLookahead();
    const expected = noReleases(tokens.length);
    expected[4] = ["Good news!"];
    expect(pushEach(lookahead, tokens)).toEqual(expected);
    expect(lookahead.finish()).toEqual(["Your order shipped."]);
  });

  it("T5: releases the reaction and the lead-in sentence together at the next content delta", () => {
    const tokens = ["Sure", "!", " Let", " me", " check", " that", ".", " Your", " order", " shipped."];
    const lookahead = new G16bLookahead();
    const expected = noReleases(tokens.length);
    expected[8] = ["Sure!", "Let me check that."];
    expect(pushEach(lookahead, tokens)).toEqual(expected);
    expect(lookahead.finish()).toEqual(["Your order shipped."]);
    expect(lookahead.onToolCall()).toEqual({ preToolText: "", alreadyReleased: true });
  });

  it("T6: releases the reaction when the text only starts like an opener", () => {
    const tokens = ["Sure", "!", " Just", " a", " quick", " note", "."];
    const lookahead = new G16bLookahead();
    const expected = noReleases(tokens.length);
    expected[4] = ["Sure!"];
    expect(pushEach(lookahead, tokens)).toEqual(expected);
    expect(lookahead.finish()).toEqual(["Just a quick note."]);
  });

  it("T7: releases the reaction and the lead-in sentence on finish with no tool call", () => {
    const tokens = ["Sure", "!", " Let", " me", " check", " that", "."];
    const lookahead = new G16bLookahead();
    expect(pushEach(lookahead, tokens)).toEqual(noReleases(tokens.length));
    expect(lookahead.hasReleasedReply).toBe(false);
    expect(lookahead.finish()).toEqual(["Sure!", "Let me check that."]);
    expect(lookahead.hasReleasedReply).toBe(true);
  });
});
