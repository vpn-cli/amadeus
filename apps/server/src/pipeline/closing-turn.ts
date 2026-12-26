// G28 (amends G21): a closing turn (the caller says goodbye) does not force a tool call.
const CURLY_APOSTROPHE_RE = /[\u2018\u2019]/g;
const CLOSING_PHRASE_RE =
  /\b(?:bye|goodbye|good\s+bye|see\s+you|take\s+care|that's\s+all|that\s+is\s+all|that\s+will\s+be\s+all|have\s+a\s+(?:good|nice|great)\s+(?:day|one|evening|night|weekend))\b/i;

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
