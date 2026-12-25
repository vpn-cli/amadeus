// Locked test of S5 (run 20261225-0458-evalfix): rule G29, the lookahead holds a short reaction before a lead-in sentence.
// The verifier wrote this file from the plan, before the code. Do not change it.
import { describe, expect, it } from "vitest";
import { SentenceSplitter } from "./chunker.js";
import { G16bLookahead } from "./lookahead.js";
import {
  classifyLeadInStart,
  isShortReaction,
  type LeadInStart,
  PRE_TOOL_LEAD_IN_OPENERS,
  REACTION_MAX_WORDS,
} from "./pretool-lead-in.js";

/** Gives the result of `pushToken` for each token, in sequence. */
function pushAll(lookahead: G16bLookahead, tokens: readonly string[]): string[][] {
  return tokens.map((token) => lookahead.pushToken(token));
}

/** The expected results: [] for each token, and `released` at the 1-based token number of each key. */
function expectedReleases(count: number, released: Readonly<Record<number, readonly string[]>> = {}): string[][] {
  return Array.from({ length: count }, (_, index) => [...(released[index + 1] ?? [])]);
}

/** One token for each word, with the white space before the word, as a provider stream gives them. */
function wordTokens(text: string): string[] {
  return text.match(/\s*\S+/g) ?? [];
}

describe("pretool-lead-in constants (G29)", () => {
  it("has a reaction limit of 4 words and the 14 openers of the plan", () => {
    expect(REACTION_MAX_WORDS).toBe(4);
    expect([...PRE_TOOL_LEAD_IN_OPENERS].sort()).toEqual(
      [
        "let me",
        "i'll",
        "i will",
        "one moment",
        "one sec",
        "one second",
        "just a moment",
        "just a sec",
        "just a second",
        "give me",
        "hold on",
        "checking",
        "pulling",
        "looking",
      ].sort(),
    );
  });
});

describe("isShortReaction (G29)", () => {
  it.each<[string, boolean]>([
    ["Sure!", true],
    ["Sure thing!", true],
    ["No worries at all!", true],
    ["Your order 1042 has shipped.", false],
    ["Your order is on the way to you right now.", false],
  ])("%j gives %j", (sentence, expected) => {
    expect(isShortReaction(sentence)).toBe(expected);
  });
});

describe("classifyLeadInStart (G29)", () => {
  it.each<[string, LeadInStart]>([
    ["Let me pull", "lead_in"],
    ["I'll check", "lead_in"],
    ["I\u2019ll check", "lead_in"],
    ["Checking.", "lead_in"],
    ["  Let me pull", "lead_in"],
    ["LET ME PULL", "lead_in"],
    ["Let me", "undecided"],
    ["Le", "undecided"],
    ["Just a", "undecided"],
    ["", "undecided"],
    ["Your order", "reply"],
    ["Letters are", "reply"],
    ["One section", "reply"],
    ["Just a quick", "reply"],
  ])("%j gives %j", (text, expected) => {
    expect(classifyLeadInStart(text)).toBe(expected);
  });
});

describe("SentenceSplitter.pendingText (G29)", () => {
  it("gives the buffer text that is not yet a returned sentence", () => {
    const splitter = new SentenceSplitter();
    expect(splitter.pendingText).toBe("");
    expect(splitter.push("Sure!")).toEqual([]);
    expect(splitter.pendingText).toBe("Sure!");
    expect(splitter.push(" Let")).toEqual(["Sure!"]);
    expect(splitter.pendingText).toBe("Let");
    expect(splitter.push(" me")).toEqual([]);
    expect(splitter.pendingText).toBe("Let me");
    expect(splitter.flush()).toEqual(["Let me"]);
    expect(splitter.pendingText).toBe("");
  });
});

describe("G16bLookahead with a lead-in hold (G29)", () => {
  const PRE_TOOL_CASES: ReadonlyArray<readonly [string, readonly string[], string]> = [
    [
      "T1",
      ["No", " worries", " at", " all", "!", " Let", " me", " pull", " that", " up", " for", " you", " right", " now", ".", "\n\n"],
      "No worries at all! Let me pull that up for you right now.",
    ],
    [
      "T2",
      ["Sure", " thing", "!", " Let", " me", " pull", " up", " the", " latest", " status", " for", " you", ".", "\n\n"],
      "Sure thing! Let me pull up the latest status for you.",
    ],
    [
      "T3",
      ["No", " worries", "!", " Let", " me", " pull", " that", " up", " for", " you", ".", "\n\n"],
      "No worries! Let me pull that up for you.",
    ],
  ];

  it.each(PRE_TOOL_CASES)("%s: releases no text, and the tool call gets both sentences as preToolText", (_name, tokens, preToolText) => {
    const lookahead = new G16bLookahead();
    expect(pushAll(lookahead, tokens)).toEqual(expectedReleases(tokens.length));
    expect(lookahead.hasReleasedReply).toBe(false);
    expect(lookahead.onToolCall()).toEqual({ preToolText, alreadyReleased: false });
  });

  it("T4: releases a short reaction before a reply sentence at the same delta as before", () => {
    const tokens = ["Good", " news", "!", " Your", " order", " shipped", "."];
    const lookahead = new G16bLookahead();
    expect(pushAll(lookahead, tokens)).toEqual(expectedReleases(tokens.length, { 5: ["Good news!"] }));
    expect(lookahead.finish()).toEqual(["Your order shipped."]);
  });

  it("T5: releases the reaction and the lead-in sentence together at the next content delta", () => {
    const tokens = ["Sure", "!", " Let", " me", " check", " that", ".", " Your", " order", " shipped."];
    const lookahead = new G16bLookahead();
    expect(pushAll(lookahead, tokens)).toEqual(expectedReleases(tokens.length, { 9: ["Sure!", "Let me check that."] }));
    expect(lookahead.finish()).toEqual(["Your order shipped."]);
  });

  it("T6: releases the reaction when the next text only starts like an opener", () => {
    const tokens = ["Sure", "!", " Just", " a", " quick", " note", "."];
    const lookahead = new G16bLookahead();
    expect(pushAll(lookahead, tokens)).toEqual(expectedReleases(tokens.length, { 5: ["Sure!"] }));
    expect(lookahead.finish()).toEqual(["Just a quick note."]);
  });

  it("T7: releases both sentences on finish when no tool call comes", () => {
    const tokens = ["Sure", "!", " Let", " me", " check", " that", "."];
    const lookahead = new G16bLookahead();
    expect(pushAll(lookahead, tokens)).toEqual(expectedReleases(tokens.length));
    expect(lookahead.finish()).toEqual(["Sure!", "Let me check that."]);
    expect(lookahead.hasReleasedReply).toBe(true);
  });

  it("loses no text of a reply with a reaction and a lead-in sentence, with one token for each word", () => {
    for (const text of [
      "Sure thing! Let me pull up the latest status for you.",
      "Good news! Order 1042 is in transit with BlueDart and should arrive tomorrow by 6 PM.",
      "Sure thing! Let me pull that up. Order 1042 arrives tomorrow by 6 PM.",
    ]) {
      const lookahead = new G16bLookahead();
      const released = pushAll(lookahead, wordTokens(text)).flat();
      released.push(...lookahead.finish());
      expect(released.join(" ")).toBe(text);
    }
  });

  it("releases a long first sentence as before, so a later tool call is already released (A1, A14)", () => {
    const lookahead = new G16bLookahead();
    const released = pushAll(
      lookahead,
      wordTokens("Your order is on the way to you right now. It left the warehouse early this morning."),
    );
    expect(released.flat()).toEqual(["Your order is on the way to you right now."]);
    expect(lookahead.onToolCall()).toEqual({ preToolText: "", alreadyReleased: true });
  });

  it("gives a lead-in sentence with no reaction as preToolText", () => {
    const lookahead = new G16bLookahead();
    expect(pushAll(lookahead, wordTokens("Let me check that for you.")).flat()).toEqual([]);
    expect(lookahead.onToolCall()).toEqual({ preToolText: "Let me check that for you.", alreadyReleased: false });
  });
});
