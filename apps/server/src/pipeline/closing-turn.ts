// G28 (amends G21): a closing turn (the caller says goodbye) does not force a tool call.
const CURLY_APOSTROPHE_RE = /[\u2018\u2019]/g;

/** The goodbye phrases of G28, as word lists. G28 finds them at any position; G32 uses the clause rule. */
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

/** G32: lead words, closing text that can come before or after a goodbye phrase. */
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
/** G32: courtesy tails, closing text that can come before or after a goodbye phrase. */
const COURTESY_TAILS: readonly (readonly string[])[] = [
  ["thank", "you", "so", "much"],
  ["thanks", "so", "much"],
  ["thank", "you"],
  ["thanks"],
  ["then"],
  ["for", "now"],
  ["later"],
];

interface ClosingTextItem {
  readonly words: readonly string[];
  readonly goodbye: boolean;
}
/** Each item of closing text. Only a goodbye phrase has goodbye = true. */
const CLOSING_TEXT_ITEMS: readonly ClosingTextItem[] = [
  ...CLOSING_PHRASES.map((words) => ({ words, goodbye: true })),
  ...LEAD_PHRASES.map((words) => ({ words, goodbye: false })),
  ...COURTESY_TAILS.map((words) => ({ words, goodbye: false })),
];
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

const NOT_CLOSING = 0;
const CLOSING = 1;
const CLOSING_WITH_GOODBYE = 2;

/**
 * Covers the words of one clause with items of closing text, from the start to the end.
 * Gives NOT_CLOSING if no cover exists, CLOSING_WITH_GOODBYE if a cover has a goodbye phrase,
 * else CLOSING.
 */
function coverClause(words: readonly string[]): number {
  const reach: number[] = new Array<number>(words.length + 1).fill(NOT_CLOSING);
  reach[0] = CLOSING;
  for (let at = 0; at < words.length; at += 1) {
    const from = reach[at]!;
    if (from === NOT_CLOSING) {
      continue;
    }
    for (const item of CLOSING_TEXT_ITEMS) {
      const to = at + item.words.length;
      if (to > words.length || !item.words.every((word, i) => words[at + i] === word)) {
        continue;
      }
      reach[to] = Math.max(reach[to]!, item.goodbye ? CLOSING_WITH_GOODBYE : from);
    }
  }
  return reach[words.length]!;
}

/**
 * Pure G32 detector: the text is only a goodbye of the user.
 * Returns false when the text has a question mark. Else each clause must be only
 * closing text, and the text must have a minimum of one goodbye phrase of G28:
 * - A clause starts at the start of the text or after . , ! ; : or a dash.
 * - Closing text is a goodbye phrase, a lead word (okay, thanks, ...) or a courtesy
 *   tail (thank you so much, then, for now, later, ...).
 * - A clause with other words (a request, a question, "not", "say", "want") gives false.
 * Examples: "Thanks, that's all." and "See you later" give true.
 * "Tell me about your return policy. That's all." and "I don't want to say bye" give false.
 */
export function endsWithGoodbye(userText: string): boolean {
  if (userText.includes("?")) {
    return false;
  }
  const clauses: string[][] = [[]];
  for (const token of clauseTokens(userText)) {
    if (token === CLAUSE_BREAK) {
      clauses.push([]);
    } else {
      clauses[clauses.length - 1]!.push(token);
    }
  }
  let goodbye = false;
  for (const words of clauses) {
    if (words.length === 0) {
      continue;
    }
    const cover = coverClause(words);
    if (cover === NOT_CLOSING) {
      return false;
    }
    goodbye ||= cover === CLOSING_WITH_GOODBYE;
  }
  return goodbye;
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
