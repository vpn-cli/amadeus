// G28 (amends G21): a closing turn (the caller says goodbye) does not force a tool call.
const CURLY_APOSTROPHE_RE = /[\u2018\u2019]/g;

/** The closing phrases of G28, as word lists. G28 finds them at any position; G32 uses the clause rule. */
const CLOSING_PHRASES: readonly (readonly string[])[] = [
  ["bye"],
  ["bye", "now"],
  ["goodbye"],
  ["good", "bye"],
  ["see", "you"],
  ["take", "care"],
  ["that's", "all"],
  ["that", "is", "all"],
  ["that", "will", "be", "all"],
  ...["good", "nice", "great"].flatMap((adjective) =>
    ["day", "one", "evening", "night", "weekend"].map((noun) => ["have", "a", adjective, noun]),
  ),
];
const CLOSING_PHRASE_SOURCE = `(?:${CLOSING_PHRASES.map((words) => words.join(String.raw`\s+`)).join("|")})`;
const CLOSING_PHRASE_RE = new RegExp(String.raw`\b${CLOSING_PHRASE_SOURCE}\b`, "i");

/**
 * Pure G28 closing-turn detector.
 * Returns false when the text has a question mark. Else returns true when the
 * text has a closing phrase (word boundaries, case-insensitive, one or more
 * white-space characters between the words). U+2018 and U+2019 count as `'`.
 */
export function detectClosingTurn(userText: string): boolean {
  const text = userText.replace(CURLY_APOSTROPHE_RE, "'");
  if (text.includes("?")) {
    return false;
  }
  return CLOSING_PHRASE_RE.test(text);
}

/** G32: words that can come before a closing phrase in its clause. */
const LEAD_PHRASES: readonly (readonly string[])[] = [
  ["okay"],
  ["ok"],
  ["alright"],
  ["all", "right"],
  ["yeah"],
  ["yes"],
  ["so"],
  ["well"],
  ["great"],
  ["perfect"],
  ["cool"],
  ["thanks"],
  ["thank", "you"],
];
/** G32: a short courtesy tail that can come after the closing phrase. */
const COURTESY_TAILS: readonly (readonly string[])[] = [
  ["thank", "you", "so", "much"],
  ["thank", "you"],
  ["thanks"],
  ["then"],
  ["for", "now"],
  ["later"],
];
const MAX_COURTESY_TAILS = 2;
const CLAUSE_BREAK = "|";
/** A word (letters, digits, apostrophes) or a clause break: . , ! ; : a dash, or a hyphen that is not in a word. */
const CLAUSE_TOKEN_RE = /[\p{L}\p{N}']+|[.,!;:\u2012-\u2015]|(?<![\p{L}\p{N}])-|-(?![\p{L}\p{N}])/gu;
const WORD_START_RE = /^[\p{L}\p{N}']/u;
const EDGE_APOSTROPHES_RE = /^'+|'+$/g;

function clauseTokens(userText: string): string[] {
  const text = userText.replace(CURLY_APOSTROPHE_RE, "'").toLowerCase();
  const tokens: string[] = [];
  for (const match of text.matchAll(CLAUSE_TOKEN_RE)) {
    if (!WORD_START_RE.test(match[0])) {
      tokens.push(CLAUSE_BREAK);
      continue;
    }
    const word = match[0].replace(EDGE_APOSTROPHES_RE, "");
    if (word !== "") {
      tokens.push(word);
    }
  }
  return tokens;
}

/** The word count of the longest phrase that ends at tokens[end - 1], or 0. */
function phraseLengthAtEnd(
  tokens: readonly string[],
  end: number,
  phrases: readonly (readonly string[])[],
): number {
  let best = 0;
  for (const words of phrases) {
    if (words.length <= best || words.length > end) {
      continue;
    }
    const from = end - words.length;
    if (words.every((word, i) => tokens[from + i] === word)) {
      best = words.length;
    }
  }
  return best;
}

/**
 * Pure G32 detector: the text ends with a goodbye of the user.
 * Returns false when the text has a question mark. Else the last closing phrase
 * of G28 must start its own clause and end the text:
 * - A clause starts at the start of the text or after . , ! ; : or a dash.
 * - In its clause, only lead words (okay, thanks, ...) or other closing phrases
 *   can come before the phrase. Thus "not", "say", "to", "before" or "want" there gives false.
 * - After the phrase, a maximum of 2 courtesy tails can come
 *   (thanks, thank you, thank you so much, then, for now, later).
 * Examples: "Thanks, that's all." and "See you later" give true.
 * "I don't want to say bye" and "please take care of my refund" give false.
 */
export function endsWithGoodbye(userText: string): boolean {
  if (userText.includes("?")) {
    return false;
  }
  const tokens = clauseTokens(userText);
  let end = tokens.length;
  const skipBreaks = (): void => {
    while (end > 0 && tokens[end - 1] === CLAUSE_BREAK) {
      end -= 1;
    }
  };
  skipBreaks();
  for (let tails = 0; tails < MAX_COURTESY_TAILS; tails += 1) {
    const tailLength = phraseLengthAtEnd(tokens, end, COURTESY_TAILS);
    if (tailLength === 0) {
      break;
    }
    end -= tailLength;
    skipBreaks();
  }
  const phraseLength = phraseLengthAtEnd(tokens, end, CLOSING_PHRASES);
  if (phraseLength === 0) {
    return false;
  }
  let start = end - phraseLength;
  while (start > 0 && tokens[start - 1] !== CLAUSE_BREAK) {
    const leadLength = Math.max(
      phraseLengthAtEnd(tokens, start, LEAD_PHRASES),
      phraseLengthAtEnd(tokens, start, CLOSING_PHRASES),
    );
    if (leadLength === 0) {
      return false;
    }
    start -= leadLength;
  }
  return true;
}

// G30 (amends G28): a goodbye-only turn gets the goodbye clip and no LLM request.
/** The closed list of goodbye-only phrases, in normalized form (G30). */
export const GOODBYE_ONLY_PHRASES: readonly string[] = [
  "bye",
  "bye bye",
  "bye now",
  "bye for now",
  "bye thanks",
  "bye thank you",
  "goodbye",
  "good bye",
  "ok bye",
  "okay bye",
  "ok goodbye",
  "okay goodbye",
  "thanks bye",
  "thanks bye bye",
  "thanks goodbye",
  "thank you bye",
  "thank you bye bye",
  "thank you goodbye",
];

const GOODBYE_ONLY_SET: ReadonlySet<string> = new Set(GOODBYE_ONLY_PHRASES);
const NON_WORD_CHAR_RE = /[^\p{L}\p{N}\s]/gu;
const WHITE_SPACE_RUN_RE = /\s+/g;

/**
 * Pure G30 goodbye-only detector.
 * Returns false when the text has a question mark. Else it makes the text
 * lower case, changes each character that is not a letter, a digit or white
 * space to a space, collapses the white space, trims, and returns true only
 * when the result is an entry of GOODBYE_ONLY_PHRASES.
 */
export function isGoodbyeOnly(userText: string): boolean {
  if (userText.includes("?")) {
    return false;
  }
  const normalized = userText
    .toLowerCase()
    .replace(NON_WORD_CHAR_RE, " ")
    .replace(WHITE_SPACE_RUN_RE, " ")
    .trim();
  return GOODBYE_ONLY_SET.has(normalized);
}
