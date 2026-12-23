/**
 * Detectors for a "claimed check": the agent says that it checks an order, but it calls no tool.
 *
 * The patterns moved here from the spike `spikes/groq-llm` (`stream-parser.ts` and `task3e.ts`).
 * The spike imports them from this file, so only one copy exists.
 */
import { normalizeApostrophes } from "./text.js";

/** "Let me check that", "I'm checking", "I'll look that up". */
const PRESENT_CHECK_PATTERN =
  /\b(?:checking|let me check|let me look(?:\s+(?:that|this|it))?\s+up|let me verify|i(?:'ll| will| am|'m)\s+(?:check|look(?:\s+(?:that|this|it))?\s+up|verify)|looking\s+(?:that|this|it)\s+up)\b/i;

/** "I checked your order", "I've just looked that up". */
const PAST_OR_PERFECT_CHECK_PATTERN =
  /\b(?:i(?:'ve| have)?\s+(?:just\s+|already\s+)?(?:checked|looked(?:\s+(?:that|this|it))?\s+up|verified)|(?:checked|looked\s+up)\s+(?:that|it|this|again|(?:on\s+)?(?:your\s+|the\s+|my\s+)?order))\b/i;

/** Ruling G23: "need to check", "let me do that", "I'm pulling it up", "let me pull up", "I did check". */
const NEED_OR_PROMISE_CHECK_PATTERN =
  /\b(?:need\s+to\s+(?:check|look(?:\s+(?:that|this|it))?\s+up|verify|pull)|let\s+me\s+(?:do\s+that|pull|get\s+that)|(?:i'm|i\s+am)\s+(?:looking|pulling)|(?:i'll|i\s+will)\s+pull|pulling\s+(?:it|that|this|up)|i\s+did\s+(?:check|verify|look(?:\s+(?:that|this|it))?\s+up))\b/i;

const ASKS_WHICH_ORDER_PATTERN =
  /\bwhich\s+(?:order|one|of\s+(?:your|the|those|these))\b|\b(?:do|did)\s+you\s+mean\b|\bare\s+you\s+(?:asking|talking)\s+about\b|\border\s+(?:number|id)\b/i;

/**
 * True if the text says that the agent checks something now, or will check it at once.
 * The function uses the text as it is: it does not change curly apostrophes.
 */
export function hasPresentCheckClaim(text: string): boolean {
  return PRESENT_CHECK_PATTERN.test(text);
}

/**
 * True if the text says that the agent checks, will check, must check or did check something.
 * Curly apostrophes are accepted. The caller decides if a tool call makes the claim true.
 */
export function hasClaimedCheckText(text: string): boolean {
  const normalized = normalizeApostrophes(text);
  return (
    PRESENT_CHECK_PATTERN.test(normalized) ||
    PAST_OR_PERFECT_CHECK_PATTERN.test(normalized) ||
    NEED_OR_PROMISE_CHECK_PATTERN.test(normalized)
  );
}

/** True if the text is a question to the user about which order they mean. */
export function asksWhichOrder(text: string): boolean {
  const normalized = normalizeApostrophes(text);
  return normalized.includes("?") && ASKS_WHICH_ORDER_PATTERN.test(normalized);
}
