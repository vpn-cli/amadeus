// Locked contract test of run 20261224-0212-eot, subtask S2. The verifier wrote it from the plan.
// Do not change this file. If it is wrong, report a dispute.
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
  type TurnTextScore,
} from "./turn-text-rule.js";

interface Row {
  readonly text: string;
  readonly rule: TurnTextRule;
  readonly score: number | null;
}

const ROWS: readonly Row[] = [
  { text: "My order number is", rule: "dangling_word", score: 0 },
  { text: "", rule: "empty", score: null },
  { text: "   ", rule: "empty", score: null },
  { text: "?", rule: "empty", score: null },
  { text: "Wait...", rule: "open_punctuation", score: 0 },
  { text: "Wait\u2026", rule: "open_punctuation", score: 0 },
  { text: "My order is um,", rule: "open_punctuation", score: 0 },
  { text: "ten forty-", rule: "open_punctuation", score: 0 },
  { text: "My order number is,", rule: "open_punctuation", score: 0 },
  { text: "What's the status of order 1042?", rule: "terminal_punctuation", score: 1 },
  { text: "Thanks, that's all.", rule: "terminal_punctuation", score: 1 },
  { text: "My order number is.", rule: "terminal_punctuation", score: 1 },
  { text: "What is it for?", rule: "terminal_punctuation", score: 1 },
  { text: "wait..", rule: "terminal_punctuation", score: 1 },
  { text: "um", rule: "filler", score: 0 },
  { text: "My order is, um", rule: "filler", score: 0 },
  { text: "I want to", rule: "dangling_word", score: 0 },
  { text: "ORDER NUMBER IS", rule: "dangling_word", score: 0 },
  { text: "the order (the", rule: "dangling_word", score: 0 },
  { text: "I want to check my order", rule: "no_rule", score: 0.5 },
  { text: "My order number is 1042", rule: "no_rule", score: 0.5 },
  { text: "1042", rule: "no_rule", score: 0.5 },
  { text: "label_1", rule: "no_rule", score: 0.5 },
];

/** The 4 sentences of fixtures/audio/speech-normal.labels.txt. */
const SPEECH_NORMAL: readonly string[] = [
  "What's the status of order 1042?",
  "What time is it right now?",
  "Can you check my order again?",
  "Thanks, that's all.",
];

/** Text that a live STT can give, and text that is not usual. */
const PROBES: readonly string[] = [
  "",
  " ",
  "\t\n",
  "?",
  ".",
  "...",
  "um",
  "1042",
  "is",
  "the",
  "I want to",
  "My order\nnumber is",
  "na\u00efve caf\u00e9",
  "\u0928\u092e\u0938\u094d\u0924\u0947",
  "\ud83d\ude00",
  "\ud83d",
  "\u0000",
  "order ".repeat(4000),
  "a".repeat(20_000),
];

describe("turn-text-rule (locked): constants", () => {
  it("has the rules, the word lists and the scores of the plan", () => {
    expect(TURN_TEXT_RULES).toEqual(["empty", "open_punctuation", "terminal_punctuation", "filler", "dangling_word", "no_rule"]);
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

describe("turn-text-rule (locked): examples", () => {
  it("the rows cover each rule", () => {
    expect(new Set(ROWS.map((row) => row.rule))).toEqual(new Set(TURN_TEXT_RULES));
  });

  it.each(ROWS)("scoreTurnText($text) -> $rule, $score", ({ text, rule, score }) => {
    const expected: TurnTextScore = { score, rule };
    expect(scoreTurnText(text)).toEqual(expected);
  });

  it("the example of the task is not complete, with white space at the ends and in each letter case", () => {
    for (const text of ["My order number is ", "  My order number is", "\tMy order number is\n", "MY ORDER NUMBER IS", "my order number is"]) {
      expect(scoreTurnText(text)).toEqual({ score: 0, rule: "dangling_word" });
    }
  });

  it("each dangling word and each filler word at the end gives the score 0", () => {
    expect(TURN_TEXT_DANGLING_WORDS).toHaveLength(23);
    for (const word of TURN_TEXT_DANGLING_WORDS) {
      expect(scoreTurnText(`my order ${word}`)).toEqual({ score: 0, rule: "dangling_word" });
    }
    for (const word of TURN_TEXT_FILLER_WORDS) {
      expect(scoreTurnText(`my order ${word}`)).toEqual({ score: 0, rule: "filler" });
    }
  });

  it("each of the 4 sentences of speech-normal is complete", () => {
    for (const text of SPEECH_NORMAL) {
      expect(scoreTurnText(text)).toEqual({ score: 1, rule: "terminal_punctuation" });
    }
  });
});

describe("turn-text-rule (locked): any text", () => {
  it("does not throw, and gives a plain object with a known rule and a score of null or 0 to 1", () => {
    for (const text of PROBES) {
      const result = scoreTurnText(text);
      expect(typeof (result as { then?: unknown }).then).toBe("undefined");
      expect(TURN_TEXT_RULES).toContain(result.rule);
      if (result.score !== null) {
        expect(result.score).toBeGreaterThanOrEqual(0);
        expect(result.score).toBeLessThanOrEqual(1);
      }
    }
  });

  it("gives the results of the rules for text that is not usual", () => {
    expect(scoreTurnText("\t\n")).toEqual({ score: null, rule: "empty" });
    expect(scoreTurnText(".")).toEqual({ score: null, rule: "empty" });
    expect(scoreTurnText("...")).toEqual({ score: null, rule: "empty" });
    expect(scoreTurnText("\u0928\u092e\u0938\u094d\u0924\u0947")).toEqual({ score: null, rule: "empty" });
    expect(scoreTurnText("\ud83d\ude00")).toEqual({ score: null, rule: "empty" });
    expect(scoreTurnText("\ud83d")).toEqual({ score: null, rule: "empty" });
    expect(scoreTurnText("\u0000")).toEqual({ score: null, rule: "empty" });
    expect(scoreTurnText("is")).toEqual({ score: 0, rule: "dangling_word" });
    expect(scoreTurnText("My order\nnumber is")).toEqual({ score: 0, rule: "dangling_word" });
    expect(scoreTurnText("na\u00efve caf\u00e9")).toEqual({ score: 0.5, rule: "no_rule" });
    expect(scoreTurnText("order ".repeat(4000))).toEqual({ score: 0.5, rule: "no_rule" });
    expect(scoreTurnText("a".repeat(20_000))).toEqual({ score: 0.5, rule: "no_rule" });
  });

  it("two runs on the same inputs give the same results", () => {
    const first = [...PROBES, ...ROWS.map((row) => row.text)].map((text) => JSON.stringify(scoreTurnText(text)));
    const second = [...PROBES, ...ROWS.map((row) => row.text)].map((text) => JSON.stringify(scoreTurnText(text)));
    expect(second).toEqual(first);
  });
});
