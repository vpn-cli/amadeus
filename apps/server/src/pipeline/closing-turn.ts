// G28 (amends G21): a closing turn (the caller says goodbye) does not force a tool call.
const CURLY_APOSTROPHE_RE = /[\u2018\u2019]/g;
/** The closing phrases of G28. G32 uses the same phrases at the end of the text. */
const CLOSING_PHRASE_SOURCE = String.raw`(?:bye|goodbye|good\s+bye|see\s+you|take\s+care|that's\s+all|that\s+is\s+all|that\s+will\s+be\s+all|have\s+a\s+(?:good|nice|great)\s+(?:day|one|evening|night|weekend))`;
const CLOSING_PHRASE_RE = new RegExp(String.raw`\b${CLOSING_PHRASE_SOURCE}\b`, "i");
const ENDS_WITH_CLOSING_PHRASE_RE = new RegExp(String.raw`(?:^|\s)${CLOSING_PHRASE_SOURCE}$`);
const NON_WORD_OR_APOSTROPHE_RE = /[^\p{L}\p{N}\s']/gu;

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

/**
 * Pure G32 detector: the text ends with a closing phrase of G28.
 * Returns false when the text has a question mark. Else it changes U+2018 and
 * U+2019 to `'`, makes the text lower case, changes each character that is not
 * a letter, a digit, white space or `'` to a space, collapses the white space,
 * trims, and returns true only when the result ends with a closing phrase.
 * Example: "Okay. Bye bye. Bye." gives true, "please take care of my refund" gives false.
 */
export function endsWithGoodbye(userText: string): boolean {
  if (userText.includes("?")) {
    return false;
  }
  const normalized = userText
    .replace(CURLY_APOSTROPHE_RE, "'")
    .toLowerCase()
    .replace(NON_WORD_OR_APOSTROPHE_RE, " ")
    .replace(WHITE_SPACE_RUN_RE, " ")
    .trim();
  return ENDS_WITH_CLOSING_PHRASE_RE.test(normalized);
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
