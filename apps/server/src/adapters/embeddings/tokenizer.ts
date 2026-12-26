// A BERT WordPiece tokenizer for tokenizer.json files of the Hugging Face tokenizers format.
// Pure: no I/O. It accepts only the settings that the two pinned tokenizer.json files have
// (BertNormalizer, BertPreTokenizer, WordPiece, the template [CLS] $A [SEP]), and throws for other settings.
// The steps follow the Rust code of the Hugging Face tokenizers library (BertNormalizer, BertPreTokenizer
// and WordPiece). The script `reference` of the spike compares the ids with that library.
// A copy of spikes/help-embeddings/tokenizer.ts (PR #63).

export interface BertEncoding {
  readonly ids: readonly number[];
  /** The tokens before the ids, with [CLS] and [SEP]. */
  readonly tokens: readonly string[];
}

export interface BertTokenizer {
  readonly vocabSize: number;
  /**
   * Tokens of one text: [CLS], the word pieces and [SEP].
   * If the text has more than maxTokens - 2 word pieces, the end of the text is cut.
   */
  encode(text: string, maxTokens: number): BertEncoding;
}

interface TokenizerSettings {
  readonly cleanText: boolean;
  readonly handleChineseChars: boolean;
  readonly stripAccents: boolean;
  readonly lowercase: boolean;
  readonly unkToken: string;
  readonly prefix: string;
  readonly maxInputCharsPerWord: number;
  readonly clsToken: string;
  readonly sepToken: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
  throw new Error(`tokenizer.json is not supported: ${message}`);
}

function field(obj: Record<string, unknown>, key: string, where: string): unknown {
  if (!(key in obj)) fail(`${where} has no field ${key}`);
  return obj[key];
}

function bool(obj: Record<string, unknown>, key: string, where: string): boolean {
  const value = field(obj, key, where);
  if (typeof value !== "boolean") fail(`${where}.${key} is not true or false`);
  return value;
}

function text(obj: Record<string, unknown>, key: string, where: string): string {
  const value = field(obj, key, where);
  if (typeof value !== "string") fail(`${where}.${key} is not a string`);
  return value;
}

function record(obj: Record<string, unknown>, key: string, where: string): Record<string, unknown> {
  const value = field(obj, key, where);
  if (!isRecord(value)) fail(`${where}.${key} is not an object`);
  return value;
}

/** The id of a special token of the template: { SpecialToken: { id } }. */
function specialTokenOf(piece: unknown, where: string): string {
  if (!isRecord(piece) || !isRecord(piece.SpecialToken) || typeof piece.SpecialToken.id !== "string") {
    fail(`${where} is not a special token`);
  }
  return piece.SpecialToken.id;
}

/** Reads the settings and the vocabulary of a parsed tokenizer.json. Throws for a setting that this code does not do. */
export function parseBertTokenizer(json: unknown): BertTokenizer {
  if (!isRecord(json)) fail("the file is not a JSON object");

  const normalizer = record(json, "normalizer", "root");
  if (normalizer.type !== "BertNormalizer") fail(`normalizer.type is ${JSON.stringify(normalizer.type)}, not BertNormalizer`);
  const lowercase = bool(normalizer, "lowercase", "normalizer");
  const stripRaw = field(normalizer, "strip_accents", "normalizer");
  if (stripRaw !== null && typeof stripRaw !== "boolean") fail("normalizer.strip_accents is not null, true or false");
  // The Rust code: strip_accents.unwrap_or(lowercase).
  const stripAccents = stripRaw === null ? lowercase : stripRaw;

  const pre = record(json, "pre_tokenizer", "root");
  if (pre.type !== "BertPreTokenizer") fail(`pre_tokenizer.type is ${JSON.stringify(pre.type)}, not BertPreTokenizer`);

  const model = record(json, "model", "root");
  if (model.type !== "WordPiece") fail(`model.type is ${JSON.stringify(model.type)}, not WordPiece`);
  const maxInputCharsPerWord = field(model, "max_input_chars_per_word", "model");
  if (typeof maxInputCharsPerWord !== "number" || !Number.isInteger(maxInputCharsPerWord) || maxInputCharsPerWord < 1) {
    fail("model.max_input_chars_per_word is not a whole number of 1 or more");
  }
  const vocabRaw = record(model, "vocab", "model");
  const vocab = new Map<string, number>();
  for (const [token, id] of Object.entries(vocabRaw)) {
    if (typeof id !== "number" || !Number.isInteger(id) || id < 0) fail(`the id of the token ${JSON.stringify(token)} is not valid`);
    vocab.set(token, id);
  }

  const post = record(json, "post_processor", "root");
  if (post.type !== "TemplateProcessing") fail(`post_processor.type is ${JSON.stringify(post.type)}, not TemplateProcessing`);
  const single = field(post, "single", "post_processor");
  if (!Array.isArray(single) || single.length !== 3) fail("post_processor.single is not [special, $A, special]");
  const middle: unknown = single[1];
  if (!isRecord(middle) || !isRecord(middle.Sequence) || middle.Sequence.id !== "A") {
    fail("post_processor.single[1] is not the sequence A");
  }

  const settings: TokenizerSettings = {
    cleanText: bool(normalizer, "clean_text", "normalizer"),
    handleChineseChars: bool(normalizer, "handle_chinese_chars", "normalizer"),
    stripAccents,
    lowercase,
    unkToken: text(model, "unk_token", "model"),
    prefix: text(model, "continuing_subword_prefix", "model"),
    maxInputCharsPerWord,
    clsToken: specialTokenOf(single[0], "post_processor.single[0]"),
    sepToken: specialTokenOf(single[2], "post_processor.single[2]"),
  };
  for (const token of [settings.unkToken, settings.clsToken, settings.sepToken]) {
    if (!vocab.has(token)) fail(`the vocabulary has no token ${token}`);
  }
  return createBertTokenizer(vocab, settings);
}

/** Control characters, as the Rust function is_control: category C, but not tab, line feed or carriage return. */
function isControl(ch: string): boolean {
  if (ch === "\t" || ch === "\n" || ch === "\r") return false;
  return /^\p{C}$/u.test(ch);
}

/** Whitespace, as the Rust function is_whitespace: tab, line feed, carriage return or a white space character. */
function isWhitespace(ch: string): boolean {
  if (ch === "\t" || ch === "\n" || ch === "\r") return true;
  return /^\s$/u.test(ch);
}

/** Punctuation, as the Rust function is_bert_punc: ASCII punctuation or Unicode category P. */
export function isBertPunctuation(ch: string): boolean {
  const cp = ch.codePointAt(0) ?? 0;
  if ((cp >= 33 && cp <= 47) || (cp >= 58 && cp <= 64) || (cp >= 91 && cp <= 96) || (cp >= 123 && cp <= 126)) {
    return true;
  }
  return /^\p{P}$/u.test(ch);
}

/** The CJK code point blocks of the Rust function is_chinese_char. */
function isChineseChar(cp: number): boolean {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x20000 && cp <= 0x2a6df) ||
    (cp >= 0x2a700 && cp <= 0x2b73f) ||
    (cp >= 0x2b740 && cp <= 0x2b81f) ||
    (cp >= 0x2b920 && cp <= 0x2ceaf) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x2f800 && cp <= 0x2fa1f)
  );
}

/** The BertNormalizer steps, in the sequence of the Rust code: clean, Chinese characters, accents, lower case. */
export function bertNormalize(input: string, settings: Pick<TokenizerSettings, "cleanText" | "handleChineseChars" | "stripAccents" | "lowercase">): string {
  let out = input;
  if (settings.cleanText) {
    let cleaned = "";
    for (const ch of out) {
      const cp = ch.codePointAt(0) ?? 0;
      if (cp === 0 || cp === 0xfffd || isControl(ch)) continue;
      cleaned += isWhitespace(ch) ? " " : ch;
    }
    out = cleaned;
  }
  if (settings.handleChineseChars) {
    let spaced = "";
    for (const ch of out) {
      spaced += isChineseChar(ch.codePointAt(0) ?? 0) ? ` ${ch} ` : ch;
    }
    out = spaced;
  }
  if (settings.stripAccents) {
    out = out.normalize("NFD").replace(/\p{Mn}/gu, "");
  }
  if (settings.lowercase) {
    out = out.toLowerCase();
  }
  return out;
}

/** The BertPreTokenizer step: split at whitespace (removed) and at each punctuation character (kept as a word). */
export function bertPreTokenize(normalized: string): string[] {
  const words: string[] = [];
  let current = "";
  for (const ch of normalized) {
    if (isWhitespace(ch)) {
      if (current !== "") words.push(current);
      current = "";
    } else if (isBertPunctuation(ch)) {
      if (current !== "") words.push(current);
      words.push(ch);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current !== "") words.push(current);
  return words;
}

/** The WordPiece step for one word: the longest match first, from the start of the word. */
export function wordPiece(
  word: string,
  vocab: ReadonlyMap<string, number>,
  settings: Pick<TokenizerSettings, "unkToken" | "prefix" | "maxInputCharsPerWord">,
): string[] {
  const chars = [...word];
  if (chars.length > settings.maxInputCharsPerWord) return [settings.unkToken];
  const pieces: string[] = [];
  let start = 0;
  while (start < chars.length) {
    let end = chars.length;
    let found: string | null = null;
    while (start < end) {
      const sub = (start > 0 ? settings.prefix : "") + chars.slice(start, end).join("");
      if (vocab.has(sub)) {
        found = sub;
        break;
      }
      end -= 1;
    }
    if (found === null) return [settings.unkToken];
    pieces.push(found);
    start = end;
  }
  return pieces;
}

function createBertTokenizer(vocab: ReadonlyMap<string, number>, settings: TokenizerSettings): BertTokenizer {
  const idOf = (token: string): number => {
    const id = vocab.get(token);
    if (id === undefined) throw new Error(`the vocabulary has no token ${token}`);
    return id;
  };
  return {
    vocabSize: vocab.size,
    encode(input: string, maxTokens: number): BertEncoding {
      if (!Number.isInteger(maxTokens) || maxTokens < 2) {
        throw new RangeError(`maxTokens must be a whole number of 2 or more, not ${maxTokens}`);
      }
      const pieces: string[] = [];
      for (const word of bertPreTokenize(bertNormalize(input, settings))) {
        pieces.push(...wordPiece(word, vocab, settings));
      }
      const kept = pieces.slice(0, maxTokens - 2);
      const tokens = [settings.clsToken, ...kept, settings.sepToken];
      return { ids: tokens.map(idOf), tokens };
    },
  };
}
