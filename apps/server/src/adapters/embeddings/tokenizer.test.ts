// Tests of the WordPiece tokenizer with a small fake tokenizer.json. No model file and no network.
import { describe, expect, it } from "vitest";
import { bertNormalize, bertPreTokenize, isBertPunctuation, parseBertTokenizer, wordPiece } from "./tokenizer.js";

const VOCAB: Record<string, number> = {
  "[PAD]": 0,
  "[UNK]": 1,
  "[CLS]": 2,
  "[SEP]": 3,
  un: 4,
  "##aff": 5,
  "##able": 6,
  refund: 7,
  "##s": 8,
  ".": 9,
  "'": 10,
  t: 11,
  cafe: 12,
  "499": 13,
  "-": 14,
  c: 15,
  usb: 16,
  "##b": 17,
};

/** A tokenizer.json with the settings of the 2 pinned files and a small vocabulary. */
function fakeTokenizerJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: "1.0",
    normalizer: { type: "BertNormalizer", clean_text: true, handle_chinese_chars: true, strip_accents: null, lowercase: true },
    pre_tokenizer: { type: "BertPreTokenizer" },
    post_processor: {
      type: "TemplateProcessing",
      single: [{ SpecialToken: { id: "[CLS]", type_id: 0 } }, { Sequence: { id: "A", type_id: 0 } }, { SpecialToken: { id: "[SEP]", type_id: 0 } }],
    },
    model: { type: "WordPiece", unk_token: "[UNK]", continuing_subword_prefix: "##", max_input_chars_per_word: 100, vocab: VOCAB },
    ...overrides,
  };
}

const SETTINGS = { cleanText: true, handleChineseChars: true, stripAccents: true, lowercase: true };

describe("bertNormalize", () => {
  it("lower-cases, removes accents and control characters, and changes whitespace to a space", () => {
    expect(bertNormalize("Caf\u00e9\tREFUNDS\u0000\n", SETTINGS)).toBe("cafe refunds ");
    expect(bertNormalize("a\u200bb", SETTINGS)).toBe("ab");
  });

  it("puts spaces around a CJK character", () => {
    expect(bertNormalize("a\u4e2db", SETTINGS)).toBe("a \u4e2d b");
  });

  it("keeps the case and the accents when lowercase is false", () => {
    expect(bertNormalize("Caf\u00e9", { ...SETTINGS, stripAccents: false, lowercase: false })).toBe("Caf\u00e9");
  });
});

describe("bertPreTokenize", () => {
  it("splits at whitespace and keeps each punctuation character as a word", () => {
    expect(bertPreTokenize("don't  pay 499-rupees.")).toEqual(["don", "'", "t", "pay", "499", "-", "rupees", "."]);
    expect(bertPreTokenize("   ")).toEqual([]);
  });

  it("knows ASCII and Unicode punctuation", () => {
    expect(["!", "/", ":", "@", "[", "`", "{", "~", "\u00bf", "\u2014"].every(isBertPunctuation)).toBe(true);
    expect(["a", "0", " ", "\u00e9"].some(isBertPunctuation)).toBe(false);
  });
});

describe("wordPiece", () => {
  const vocab = new Map(Object.entries(VOCAB));
  const settings = { unkToken: "[UNK]", prefix: "##", maxInputCharsPerWord: 100 };

  it("takes the longest match first", () => {
    expect(wordPiece("unaffable", vocab, settings)).toEqual(["un", "##aff", "##able"]);
    expect(wordPiece("refunds", vocab, settings)).toEqual(["refund", "##s"]);
  });

  it("gives [UNK] for the whole word when one part has no match", () => {
    expect(wordPiece("unaffablex", vocab, settings)).toEqual(["[UNK]"]);
  });

  it("gives [UNK] for a word longer than the maximum", () => {
    expect(wordPiece("refunds", vocab, { ...settings, maxInputCharsPerWord: 6 })).toEqual(["[UNK]"]);
  });
});

describe("parseBertTokenizer", () => {
  it("encodes a text with [CLS] and [SEP]", () => {
    const tokenizer = parseBertTokenizer(fakeTokenizerJson());
    expect(tokenizer.vocabSize).toBe(Object.keys(VOCAB).length);
    const encoding = tokenizer.encode("Unaffable REFUNDS.", 512);
    expect(encoding.tokens).toEqual(["[CLS]", "un", "##aff", "##able", "refund", "##s", ".", "[SEP]"]);
    expect(encoding.ids).toEqual([2, 4, 5, 6, 7, 8, 9, 3]);
    expect(tokenizer.encode("", 512).ids).toEqual([2, 3]);
  });

  it("cuts the end of a long text so that the total is maxTokens", () => {
    const tokenizer = parseBertTokenizer(fakeTokenizerJson());
    expect(tokenizer.encode("refunds refunds", 4).tokens).toEqual(["[CLS]", "refund", "##s", "[SEP]"]);
    expect(() => tokenizer.encode("refunds", 1)).toThrow(RangeError);
  });

  it("follows strip_accents: null gives the value of lowercase", () => {
    const tokenizer = parseBertTokenizer(fakeTokenizerJson());
    expect(tokenizer.encode("CAF\u00c9", 512).tokens).toEqual(["[CLS]", "cafe", "[SEP]"]);
  });

  it("throws for a setting that the code does not do", () => {
    expect(() => parseBertTokenizer(fakeTokenizerJson({ normalizer: { type: "NFC" } }))).toThrow(/BertNormalizer/);
    expect(() => parseBertTokenizer(fakeTokenizerJson({ pre_tokenizer: { type: "Whitespace" } }))).toThrow(/BertPreTokenizer/);
    expect(() =>
      parseBertTokenizer(
        fakeTokenizerJson({ model: { type: "BPE", unk_token: "[UNK]", continuing_subword_prefix: "##", max_input_chars_per_word: 100, vocab: VOCAB } }),
      ),
    ).toThrow(/WordPiece/);
    expect(() => parseBertTokenizer(fakeTokenizerJson({ post_processor: { type: "BertProcessing" } }))).toThrow(/TemplateProcessing/);
    expect(() =>
      parseBertTokenizer(
        fakeTokenizerJson({ model: { type: "WordPiece", unk_token: "[NOPE]", continuing_subword_prefix: "##", max_input_chars_per_word: 100, vocab: VOCAB } }),
      ),
    ).toThrow(/\[NOPE\]/);
    expect(() => parseBertTokenizer([])).toThrow(/not a JSON object/);
  });
});
