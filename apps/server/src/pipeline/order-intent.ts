const ORDER_WORD_RE = /\b(?:order|package|parcel|delivery|shipment)\b/i;
const CHECK_WORD_RE =
  /\b(?:check|status|where|track|update|again|arrive|when|eta)\b/i;
const ORDER_DIGITS_TEST_RE =
  /\border\b(?:\s+(?:number|no\.?|id))?(?:\s+is|'s)?(?:\s*[:#])?\s*\d+\b/i;
// G27: the capture also takes each later digit run that exactly one space or one hyphen separates.
const ORDER_DIGITS_EXTRACT_RE =
  /\border\b(?:\s+(?:number|no\.?|id))?(?:\s+is|'s)?(?:\s*[:#])?\s*(\d+(?:[ -]\d+)*)\b/gi;
const DIGIT_GROUP_SEPARATOR_RE = /[ -]/;
const MAX_DIGITS_IN_GROUP = 3;
/**
 * G33: the words that can come before a bare order number, in any sequence. "Oh", "sorry" and
 * "I meant" are not in the list, because 2 eval recordings hold such turns with no order ID.
 */
const BARE_NUMBER_LEAD_WORDS = [
  "yes",
  "yeah",
  "yep",
  "no",
  "ok",
  "okay",
  "it",
  "it's",
  "its",
  "that",
  "that's",
  "is",
  "the",
  "my",
  "order",
  "number",
];
/** G33: only lead words, one number (digit groups as in G27) and final punctuation. */
const BARE_ORDER_NUMBER_RE = new RegExp(
  String.raw`^\s*(?:(?:${BARE_NUMBER_LEAD_WORDS.join("|")})[\s.,:;!-]+)*#?(\d+(?:[ -]\d+)*)[\s.,!?]*$`,
  "i",
);
/** G33: a shorter number is more likely a quantity, an age or a choice than an order number. */
const MIN_BARE_ORDER_DIGITS = 4;
const CURLY_APOSTROPHE_RE = /[\u2018\u2019]/g;

/**
 * G27: joins the digit runs into one ID when there are 2 or more runs and each
 * run has a maximum of 3 digits. In all other cases, the ID is the first run.
 */
function joinDigitGroups(captured: string): string {
  const runs = captured.split(DIGIT_GROUP_SEPARATOR_RE);
  if (runs.length >= 2 && runs.every((run) => run.length <= MAX_DIGITS_IN_GROUP)) {
    return runs.join("");
  }
  return runs[0] ?? "";
}

/**
 * G33: the order ID of a turn that is only an order number, for example `451289.` or
 * `Yes, it's 451 289.`. Gives null for each other text and for an ID of fewer than 4 digits. Also
 * gives null when rule G27 does not join all digit groups, because a part of a number is a wrong ID.
 */
function bareOrderId(userText: string): string | null {
  const captured = BARE_ORDER_NUMBER_RE.exec(userText.replace(CURLY_APOSTROPHE_RE, "'"))?.[1];
  if (captured === undefined) {
    return null;
  }
  const id = joinDigitGroups(captured);
  const hasAllDigits = id === captured.replace(/[ -]/g, "");
  return hasAllDigits && id.length >= MIN_BARE_ORDER_DIGITS ? id : null;
}

/**
 * Pure G20 order-intent detector.
 * Returns true when `userText` contains an order word and a check word
 * (word-boundary, case-insensitive), or `"order"` followed by digits, or when
 * the text is only an order number (G33).
 */
export function detectOrderIntent(userText: string): boolean {
  if (ORDER_DIGITS_TEST_RE.test(userText) || bareOrderId(userText) !== null) {
    return true;
  }
  return ORDER_WORD_RE.test(userText) && CHECK_WORD_RE.test(userText);
}

/**
 * Extracts deduped order IDs mentioned as `"order"` plus digits in user text.
 * G27: digit groups such as `451 289`, `451-289` or `1 0 8 9` give one joined ID.
 * G33: a text that is only an order number gives its ID, also with no word `"order"`.
 */
export function extractOrderIdsFromUserText(userText: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of userText.matchAll(ORDER_DIGITS_EXTRACT_RE)) {
    const captured = match[1];
    const id = captured === undefined ? undefined : joinDigitGroups(captured);
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  if (out.length === 0) {
    const bareId = bareOrderId(userText);
    if (bareId !== null) {
      out.push(bareId);
    }
  }
  return out;
}

/**
 * Merges new order IDs into an existing ordered list without duplicates.
 */
export function mergeKnownOrderIds(
  existing: readonly string[],
  incoming: readonly string[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [...existing, ...incoming]) {
    const id = raw.trim();
    if (id.length > 0 && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * Formats the G20 known-order-ids system prompt line, or returns `null` when empty.
 */
export function formatKnownOrderIdsLine(
  knownOrderIds: readonly string[],
): string | null {
  const unique = mergeKnownOrderIds(knownOrderIds, []);
  if (unique.length === 0) {
    return null;
  }
  return `Order numbers mentioned in this call: ${unique.join(", ")}.`;
}
