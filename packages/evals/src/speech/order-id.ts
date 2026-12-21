import { extractOrderIdsFromUserText } from "@amadeus/server/src/pipeline/order-intent.js";
import { normalizeTranscript } from "./normalize.js";

/** The minimum count of digits in an order ID. The seeded order IDs have 4 and 6 digits. */
export const SPEECH_MIN_ID_DIGITS = 3;

/**
 * The order-ID outcome of a transcript:
 * - `correct`: the label has an ID, and the transcript IDs are exactly that ID.
 * - `wrong`: the label has an ID, and the transcript has another ID or more than one ID.
 * - `missed`: the label has an ID, and the transcript has no ID.
 * - `none`: the label has no ID, and the transcript has no ID.
 * - `spurious`: the label has no ID, and the transcript has an ID.
 */
export type OrderIdOutcome = "correct" | "wrong" | "missed" | "none" | "spurious";

export interface OrderIdScore {
  readonly expected: string | null;
  /** The IDs of the normalized transcript (`findOrderIds`). They measure the STT. */
  readonly transcriptIds: readonly string[];
  readonly outcome: OrderIdOutcome;
  /** The IDs that the app code (`extractOrderIdsFromUserText`, G20 and G21) gets from the raw transcript. */
  readonly appIds: readonly string[];
  /** True if `appIds` is exactly `[expected]`, or empty when `expected` is null. */
  readonly appCorrect: boolean;
}

/**
 * The tokens of `normalizeTranscript(text)` that have only digits and `minDigits` or more digits.
 * Duplicates are removed. The first sequence stays.
 */
export function findOrderIds(text: string, minDigits: number = SPEECH_MIN_ID_DIGITS): string[] {
  if (!Number.isInteger(minDigits) || minDigits < 1) {
    throw new RangeError(`Invalid minDigits: ${minDigits}. Use an integer of 1 or more.`);
  }
  const ids: string[] = [];
  for (const token of normalizeTranscript(text)) {
    if (/^[0-9]+$/.test(token) && token.length >= minDigits && !ids.includes(token)) {
      ids.push(token);
    }
  }
  return ids;
}

function isExactly(ids: readonly string[], expected: string): boolean {
  return ids.length === 1 && ids[0] === expected;
}

/**
 * Scores the order ID of a transcript against the label, in two ways:
 * the transcript outcome (what the STT wrote) and the app outcome (what the server extractor gets).
 */
export function scoreOrderId(expected: string | null, transcript: string): OrderIdScore {
  const transcriptIds = findOrderIds(transcript);
  const appIds = extractOrderIdsFromUserText(transcript);

  if (expected === null) {
    return {
      expected,
      transcriptIds,
      outcome: transcriptIds.length === 0 ? "none" : "spurious",
      appIds,
      appCorrect: appIds.length === 0,
    };
  }

  const outcome: OrderIdOutcome = isExactly(transcriptIds, expected)
    ? "correct"
    : transcriptIds.length === 0
      ? "missed"
      : "wrong";
  return { expected, transcriptIds, outcome, appIds, appCorrect: isExactly(appIds, expected) };
}
