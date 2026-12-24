import { describe, expect, it } from "vitest";
import {
  scoreTurnText,
  TURN_TEXT_DANGLING_WORDS,
  TURN_TEXT_FILLER_WORDS,
  TURN_TEXT_RULES,
  TURN_TEXT_SCORE_COMPLETE,
  TURN_TEXT_SCORE_INCOMPLETE,
  TURN_TEXT_SCORE_NEUTRAL,
  type TurnTextRule,
} from "./turn-text-rule.js";

describe("pipeline/turn-text-rule", () => {
  const table: ReadonlyArray<{
    readonly text: string;
    readonly rule: TurnTextRule;
    readonly score: number | null;
  }> = [
    // The example of the task.
    { text: "My order number is", rule: "dangling_word", score: 0 },

    // empty: no Latin letter and no digit.
    { text: "", rule: "empty", score: null },
    { text: "   ", rule: "empty", score: null },
    { text: "?", rule: "empty", score: null },

    // open_punctuation: "...", U+2026, or one of , ; : - at the end.
    { text: "Wait...", rule: "open_punctuation", score: 0 },
    { text: "Wait\u2026", rule: "open_punctuation", score: 0 },
    { text: "My order is um,", rule: "open_punctuation", score: 0 },
    { text: "Let me see;", rule: "open_punctuation", score: 0 },
    { text: "My order number is:", rule: "open_punctuation", score: 0 },
    { text: "ten forty-", rule: "open_punctuation", score: 0 },

    // terminal_punctuation: . ? ! at the end. It wins over a dangling word.
    { text: "What's the status of order 1042?", rule: "terminal_punctuation", score: 1 },
    { text: "Thanks, that's all.", rule: "terminal_punctuation", score: 1 },
    { text: "My order number is.", rule: "terminal_punctuation", score: 1 },
    { text: "What is it for?", rule: "terminal_punctuation", score: 1 },
    { text: "Great!", rule: "terminal_punctuation", score: 1 },
    { text: "wait..", rule: "terminal_punctuation", score: 1 },

    // filler: the last word is a filler word.
    { text: "um", rule: "filler", score: 0 },
    { text: "My order is, um", rule: "filler", score: 0 },
    { text: "Hmm", rule: "filler", score: 0 },

    // dangling_word: the last word needs more words.
    { text: "I want to", rule: "dangling_word", score: 0 },
    { text: "ORDER NUMBER IS", rule: "dangling_word", score: 0 },
    { text: "the order (the", rule: "dangling_word", score: 0 },
    { text: "  my order number is  ", rule: "dangling_word", score: 0 },

    // no_rule: no rule applies.
    { text: "I want to check my order", rule: "no_rule", score: 0.5 },
    { text: "My order number is 1042", rule: "no_rule", score: 0.5 },
    { text: "1042", rule: "no_rule", score: 0.5 },
    { text: "label_1", rule: "no_rule", score: 0.5 },
  ];

  it("the table covers each rule of TURN_TEXT_RULES", () => {
    expect(new Set(table.map((row) => row.rule))).toEqual(new Set(TURN_TEXT_RULES));
  });

  it.each(table)("scoreTurnText($text) -> $rule, $score", ({ text, rule, score }) => {
    expect(scoreTurnText(text)).toEqual({ score, rule });
  });

  it("gives the dangling_word rule for each dangling word at the end", () => {
    for (const word of TURN_TEXT_DANGLING_WORDS) {
      expect(scoreTurnText(`my order ${word}`)).toEqual({ score: 0, rule: "dangling_word" });
    }
  });

  it("gives the filler rule for each filler word at the end", () => {
    for (const word of TURN_TEXT_FILLER_WORDS) {
      expect(scoreTurnText(`my order ${word}`)).toEqual({ score: 0, rule: "filler" });
    }
  });

  it("has the rules, the word lists and the scores of the plan", () => {
    expect(TURN_TEXT_RULES).toEqual([
      "empty",
      "open_punctuation",
      "terminal_punctuation",
      "filler",
      "dangling_word",
      "no_rule",
    ]);
    expect(TURN_TEXT_FILLER_WORDS).toEqual(["um", "uh", "er", "erm", "hmm"]);
    expect(TURN_TEXT_DANGLING_WORDS).toEqual([
      "a",
      "an",
      "the",
      "and",
      "or",
      "but",
      "because",
      "to",
      "of",
      "for",
      "with",
      "at",
      "from",
      "about",
      "is",
      "are",
      "was",
      "were",
      "am",
      "my",
      "your",
      "our",
      "their",
    ]);
    expect(TURN_TEXT_SCORE_COMPLETE).toBe(1);
    expect(TURN_TEXT_SCORE_NEUTRAL).toBe(0.5);
    expect(TURN_TEXT_SCORE_INCOMPLETE).toBe(0);
  });
});
