import { describe, expect, it } from "vitest";
import { computeHeardPrefix } from "../session/heard.js";
import type { SentenceRecord } from "../session/types.js";
import { isCutReply } from "./cut-reply.js";
import { completeHeardSentences } from "./heard-history.js";

// G35: the text of an interrupted reply in the LLM history.

describe("completeHeardSentences (G35)", () => {
  it.each([
    // The heard texts of the live call of 2026-12-28 (session 43e31948): no complete sentence.
    ["It should arrive...", ""],
    ["Could you...", ""],
    // DESIGN §7.2, worked examples.
    ["Your order 1042 has shipped. It...", "Your order 1042 has shipped."],
    ["Your...", ""],
    ["Your order...", ""],
    // A model acknowledgement, then the reply.
    ["Let me check...", ""],
    [
      "Let me check that for you. Your order 1042 has shipped. It...",
      "Let me check that for you. Your order 1042 has shipped.",
    ],
    // `?` and `!` end a sentence.
    ["Good news! Your order 1042 is in transit with BlueDart and should...", "Good news!"],
    ["Is that right? Say yes to...", "Is that right?"],
    // A sentence end with a closing quote.
    ['You said "cancel it." I can...', 'You said "cancel it."'],
  ])("%j gives %j", (heard, expected) => {
    expect(completeHeardSentences(heard)).toBe(expected);
  });

  it.each([
    // The interrupt came at the end of a sentence, so the heard text has no cut mark.
    "Your order 1042 has shipped.",
    "Your order 1042 has shipped. It arrives tomorrow.",
    "Sure",
    "",
  ])("does not change %j, which has no cut mark", (heard) => {
    expect(completeHeardSentences(heard)).toBe(heard);
  });

  it("removes white space at the start and the end", () => {
    expect(completeHeardSentences("  Your order 1042 has shipped. It...  ")).toBe(
      "Your order 1042 has shipped.",
    );
    expect(completeHeardSentences("  It should arrive...  ")).toBe("");
  });

  it.each([
    // The cut is after an abbreviation or in a decimal: not a sentence end.
    ["It costs 3.5 dollars. Please ask Dr....", "It costs 3.5 dollars."],
    ["The total is 3....", ""],
    ["Returns are free, e.g. for a wrong size. A refund...", "Returns are free, e.g. for a wrong size."],
    // An ellipsis of the model is not a sentence end.
    ["Hmm... let me see. One...", "Hmm... let me see."],
    ["Well...", ""],
  ])("uses the sentence boundaries of SentenceSplitter: %j gives %j", (heard, expected) => {
    expect(completeHeardSentences(heard)).toBe(expected);
  });

  it("gives a text that G34 does not call cut, at each interrupt time of a 3-sentence reply", () => {
    const texts = ["Your order 1042 has shipped.", "It arrives tomorrow by 6 PM.", "Need anything else?"];
    const sentences: SentenceRecord[] = texts.map((text, idx) => ({ idx, text }));
    const results = new Set<string>();
    let withCutMark = 0;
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
      const kept = completeHeardSentences(heard.text);
      if (heard.text.endsWith("...")) {
        withCutMark += 1;
      }
      expect(isCutReply(kept)).toBe(false);
      expect(kept.endsWith("...")).toBe(false);
      // The kept text is the start of the heard text, and it holds whole sentences only.
      expect(heard.text.startsWith(kept)).toBe(true);
      results.add(kept);
    }
    // `heard.ts` puts the cut mark in more than half of the 181 interrupt times.
    expect(withCutMark).toBeGreaterThan(90);
    expect([...results]).toEqual([
      "",
      texts[0],
      `${texts[0]} ${texts[1]}`,
      `${texts[0]} ${texts[1]} ${texts[2]}`,
    ]);
  });
});
