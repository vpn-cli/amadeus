import { type OrderIdScore, scoreOrderId } from "./order-id.js";
import { type WordErrorResult, wordErrorRate } from "./wer.js";

/** The condition id of the rows of the TTS round trip. */
export const SPEECH_ROUND_TRIP_CONDITION_ID = "tts-round-trip";

/** The speaker of the rows of the TTS round trip. */
export const SPEECH_ROUND_TRIP_SPEAKER = "tts";

export interface TranscriptScore {
  readonly wer: WordErrorResult;
  readonly orderId: OrderIdScore;
}

/** Scores one transcript against its label: the WER and the order-ID outcomes. */
export function scoreTranscript(
  label: { readonly text: string; readonly orderId: string | null },
  transcript: string,
): TranscriptScore {
  return { wer: wordErrorRate(label.text, transcript), orderId: scoreOrderId(label.orderId, transcript) };
}

/** One scored transcript of a speech run. */
export interface SpeechResultRow {
  /** The id of the clip or of the round-trip row. */
  readonly itemId: string;
  /** A condition id, or `SPEECH_ROUND_TRIP_CONDITION_ID`. */
  readonly conditionId: string;
  /** `human`, `synthetic`, or `SPEECH_ROUND_TRIP_SPEAKER`. */
  readonly speaker: string;
  readonly score: TranscriptScore;
}

/** The totals of one group of rows. A ratio with a zero denominator is null. No value is rounded. */
export interface SpeechGroupSummary {
  readonly key: string;
  readonly clips: number;
  readonly referenceWords: number;
  readonly errors: number;
  /** `errors / referenceWords`. */
  readonly corpusWer: number | null;
  /** The rows with 0 word errors. */
  readonly exactClips: number;
  /** The rows with an expected order ID. */
  readonly idClips: number;
  readonly idCorrect: number;
  readonly idWrong: number;
  readonly idMissed: number;
  /** `idCorrect / idClips`. */
  readonly idAccuracy: number | null;
  /** The rows with no expected order ID. */
  readonly noIdClips: number;
  /** The rows with no expected order ID that have an ID in the transcript. */
  readonly spurious: number;
  /** The rows with an expected order ID for which the app gets exactly that ID. */
  readonly appIdCorrect: number;
  /** `appIdCorrect / idClips`. */
  readonly appIdAccuracy: number | null;
  /** The rows with no expected order ID for which the app gets an ID. */
  readonly appSpurious: number;
}

interface MutableTotals {
  clips: number;
  referenceWords: number;
  errors: number;
  exactClips: number;
  idClips: number;
  idCorrect: number;
  idWrong: number;
  idMissed: number;
  noIdClips: number;
  spurious: number;
  appIdCorrect: number;
  appSpurious: number;
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

/**
 * Sums the rows for each group. The default group key is the condition id.
 * The groups keep the sequence of their first row.
 */
export function summarizeSpeechResults(
  rows: readonly SpeechResultRow[],
  groupKey: (row: SpeechResultRow) => string = (row) => row.conditionId,
): SpeechGroupSummary[] {
  const groups = new Map<string, MutableTotals>();
  for (const row of rows) {
    const key = groupKey(row);
    let totals = groups.get(key);
    if (totals === undefined) {
      totals = {
        clips: 0,
        referenceWords: 0,
        errors: 0,
        exactClips: 0,
        idClips: 0,
        idCorrect: 0,
        idWrong: 0,
        idMissed: 0,
        noIdClips: 0,
        spurious: 0,
        appIdCorrect: 0,
        appSpurious: 0,
      };
      groups.set(key, totals);
    }

    const { wer, orderId } = row.score;
    totals.clips += 1;
    totals.referenceWords += wer.referenceWords;
    totals.errors += wer.errors;
    if (wer.errors === 0) {
      totals.exactClips += 1;
    }
    if (orderId.expected === null) {
      totals.noIdClips += 1;
      if (orderId.outcome === "spurious") {
        totals.spurious += 1;
      }
      if (!orderId.appCorrect) {
        totals.appSpurious += 1;
      }
    } else {
      totals.idClips += 1;
      if (orderId.outcome === "correct") {
        totals.idCorrect += 1;
      } else if (orderId.outcome === "wrong") {
        totals.idWrong += 1;
      } else if (orderId.outcome === "missed") {
        totals.idMissed += 1;
      }
      if (orderId.appCorrect) {
        totals.appIdCorrect += 1;
      }
    }
  }

  return Array.from(groups, ([key, totals]) => ({
    key,
    ...totals,
    corpusWer: ratio(totals.errors, totals.referenceWords),
    idAccuracy: ratio(totals.idCorrect, totals.idClips),
    appIdAccuracy: ratio(totals.appIdCorrect, totals.idClips),
  }));
}
