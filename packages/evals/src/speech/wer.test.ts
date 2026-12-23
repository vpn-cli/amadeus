import { describe, expect, it } from "vitest";
import { alignWords, corpusWer, wordErrorRate } from "./wer.js";

function words(text: string): string[] {
  return text === "" ? [] : text.split(" ");
}

describe("alignWords", () => {
  it("gives only hits for equal lists", () => {
    const alignment = alignWords(words("a b c d"), words("a b c d"));
    expect(alignment).toEqual({
      hits: 4,
      substitutions: 0,
      deletions: 0,
      insertions: 0,
      referenceWords: 4,
      hypothesisWords: 4,
    });
  });

  it("gives all counts 0 for two empty lists", () => {
    expect(alignWords([], [])).toEqual({
      hits: 0,
      substitutions: 0,
      deletions: 0,
      insertions: 0,
      referenceWords: 0,
      hypothesisWords: 0,
    });
  });

  it("prefers 2 substitutions to a deletion and an insertion for 'a b' against 'b a'", () => {
    const alignment = alignWords(words("a b"), words("b a"));
    expect(alignment.substitutions).toBe(2);
    expect(alignment.deletions).toBe(0);
    expect(alignment.insertions).toBe(0);
  });

  it.each([
    ["a b c", "a x c"],
    ["a b c d e", "a c e"],
    ["a", "b c d e"],
    ["the cat sat on the mat", "a cat sat the mat today"],
    ["", "x y"],
    ["order 1042 please", "order 1043"],
  ])("gives the same distance in both directions, between |N - M| and max(N, M): %j and %j", (a, b) => {
    const forward = alignWords(words(a), words(b));
    const backward = alignWords(words(b), words(a));
    const distance = forward.substitutions + forward.deletions + forward.insertions;
    expect(backward.substitutions + backward.deletions + backward.insertions).toBe(distance);
    expect(distance).toBeGreaterThanOrEqual(Math.abs(forward.referenceWords - forward.hypothesisWords));
    expect(distance).toBeLessThanOrEqual(Math.max(forward.referenceWords, forward.hypothesisWords));
    expect(forward.hits + forward.substitutions + forward.deletions).toBe(forward.referenceWords);
    expect(forward.hits + forward.substitutions + forward.insertions).toBe(forward.hypothesisWords);
  });
});

describe("wordErrorRate", () => {
  it("gives WER 0 and N hits for the same text", () => {
    const result = wordErrorRate("What time is it right now?", "what time is it right now");
    expect(result.wer).toBe(0);
    expect(result.hits).toBe(6);
    expect(result.referenceWords).toBe(6);
  });

  it("gives D = 3 and WER 1 for an empty hypothesis", () => {
    const result = wordErrorRate("a b c", "");
    expect(result.deletions).toBe(3);
    expect(result.wer).toBe(1);
  });

  it("gives I = 2 and WER 2 for 2 extra words", () => {
    const result = wordErrorRate("a", "a b c");
    expect(result.insertions).toBe(2);
    expect(result.wer).toBe(2);
  });

  it("gives S = 1 and WER 1/6 for one changed word", () => {
    const result = wordErrorRate("What item is inside that box?", "What item is in that box?");
    expect(result.substitutions).toBe(1);
    expect(result.errors).toBe(1);
    expect(result.wer).toBeCloseTo(1 / 6, 12);
  });

  it("gives WER 0 for an order ID in digit words", () => {
    const result = wordErrorRate(
      "Hi, can you check the status of order 1042?",
      "hi can you check the status of order one zero four two",
    );
    expect(result.wer).toBe(0);
    expect(result.referenceTokens).toEqual(result.hypothesisTokens);
  });

  it("counts a brand name in two words as 2 errors", () => {
    const result = wordErrorRate(
      "Does BlueDart usually send a message before they show up?",
      "Does Blue Dart usually send a message before they show up?",
    );
    expect(result.substitutions).toBe(1);
    expect(result.insertions).toBe(1);
    expect(result.deletions).toBe(0);
    expect(result.wer).toBeCloseTo(0.2, 12);
  });

  it("counts a wrong order ID as one substitution", () => {
    const result = wordErrorRate("order 1042", "order 1043");
    expect(result.substitutions).toBe(1);
    expect(result.wer).toBe(0.5);
  });

  it("throws RangeError for a reference with no words", () => {
    expect(() => wordErrorRate("?!", "x")).toThrow(RangeError);
  });
});

describe("corpusWer", () => {
  it("divides the sum of the errors by the sum of the reference words", () => {
    const rate = corpusWer([
      { substitutions: 1, deletions: 0, insertions: 0, referenceWords: 6 },
      { substitutions: 0, deletions: 1, insertions: 1, referenceWords: 4 },
    ]);
    expect(rate).toBeCloseTo(0.3, 12);
  });

  it("gives null for no reference words", () => {
    expect(corpusWer([])).toBeNull();
    expect(corpusWer([{ substitutions: 0, deletions: 0, insertions: 2, referenceWords: 0 }])).toBeNull();
  });
});
