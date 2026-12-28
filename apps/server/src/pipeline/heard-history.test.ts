import { describe, expect, it } from "vitest";
import { computeHeardPrefix } from "../session/heard.js";
import type { SentenceRecord } from "../session/types.js";
import { cutHeardWords, interruptedReplyNote } from "./heard-history.js";

// G35: the text of an interrupted reply in the LLM history.

describe("cutHeardWords (G35)", () => {
  it.each([
    // The heard texts of the live call of 2026-12-28 (session 43e31948).
    ["It should arrive...", "It should arrive"],
    ["Could you...", "Could you"],
    // DESIGN §7.2, worked examples.
    ["Your order 1042 has shipped. It...", "Your order 1042 has shipped. It"],
    ["Your...", "Your"],
    ["Your order...", "Your order"],
    // The confirmation question of cancel_order: the words stay, with the order number.
    ["You want to cancel order 451289. Say yes to...", "You want to cancel order 451289. Say yes to"],
    // Quotes, an abbreviation and an ellipsis of the model stay as the caller heard them.
    ['You said "cancel it." I can...', 'You said "cancel it." I can'],
    ["It costs 3.5 dollars. Please ask Dr....", "It costs 3.5 dollars. Please ask Dr."],
    ["Hmm... let me see. One...", "Hmm... let me see. One"],
    ["Well...", "Well"],
  ])("%j gives the words %j", (heard, expected) => {
    expect(cutHeardWords(heard)).toBe(expected);
  });

  it.each([
    // The interrupt came at the end of a sentence, so the heard text has no cut mark.
    "Your order 1042 has shipped.",
    "Your order 1042 has shipped. It arrives tomorrow.",
    "Sure",
    "",
    "   ",
  ])("gives null for %j, which has no cut mark", (heard) => {
    expect(cutHeardWords(heard)).toBeNull();
  });

  it("removes white space at the ends, and gives an empty text for a mark with no word", () => {
    expect(cutHeardWords("  It should arrive...  ")).toBe("It should arrive");
    expect(cutHeardWords("It should arrive ...")).toBe("It should arrive");
    expect(cutHeardWords("...")).toBe("");
    expect(cutHeardWords(" ... ")).toBe("");
  });

  it("gives the heard text without the mark at each interrupt time of a 3-sentence reply", () => {
    const texts = ["Your order 1042 has shipped.", "It arrives tomorrow by 6 PM.", "Need anything else?"];
    const sentences: SentenceRecord[] = texts.map((text, idx) => ({ idx, text }));
    let withCutMark = 0;
    let withNoCutMark = 0;
    for (let playedMs = 0; playedMs <= 3600; playedMs += 20) {
      const heard = computeHeardPrefix({
        sentences,
        sentence1AudioMs: 1200,
        replyAudioMsTotal: 3540,
        playedMs,
        ackSentForTurn: false,
        ackSource: null,
        modelAckText: null,
        ackAudioMs: null,
        ackClipBytes: 0,
        msPerChar: 65,
      });
      const words = cutHeardWords(heard.text);
      if (heard.text.endsWith("...")) {
        withCutMark += 1;
        // The words and the mark are the heard text: no heard word is lost.
        expect(`${String(words)}...`).toBe(heard.text);
        expect(String(words).endsWith(".")).toBe(false);
      } else {
        withNoCutMark += 1;
        expect(words).toBeNull();
      }
    }
    // `heard.ts` puts the cut mark in more than half of the 181 interrupt times.
    expect(withCutMark).toBeGreaterThan(90);
    expect(withCutMark + withNoCutMark).toBe(181);
  });
});

describe("interruptedReplyNote (G35)", () => {
  it("gives the note of the measurement, with the heard words in quotes", () => {
    expect(interruptedReplyNote("It should arrive")).toBe(
      'The caller interrupted your reply to the message above. The caller heard only these words: "It should arrive"',
    );
  });

  it("has no cut mark", () => {
    expect(interruptedReplyNote("You want to cancel order 451289. Say yes to")).not.toContain("...");
  });
});
