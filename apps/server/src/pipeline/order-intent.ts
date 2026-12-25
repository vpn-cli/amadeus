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
 * Pure G20 order-intent detector.
 * Returns true when `userText` contains an order word and a check word
 * (word-boundary, case-insensitive), or `"order"` followed by digits.
 */
export function detectOrderIntent(userText: string): boolean {
  if (ORDER_DIGITS_TEST_RE.test(userText)) {
    return true;
  }
  return ORDER_WORD_RE.test(userText) && CHECK_WORD_RE.test(userText);
}

/**
 * Extracts deduped order IDs mentioned as `"order"` plus digits in user text.
 * G27: digit groups such as `451 289`, `451-289` or `1 0 8 9` give one joined ID.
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
