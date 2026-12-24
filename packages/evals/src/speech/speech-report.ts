import type { SpeechGroupSummary } from "./score.js";

/** The line of the report when the cache has no transcript. */
export const SPEECH_NOT_RUN_LINE = "The speech set was not run.";

/** The cell of a condition that does not have all its transcripts in the cache. */
export const SPEECH_NOT_COMPLETE_CELL = "not complete";

/** An order-ID rate with fewer samples than this gets a warning line. */
export const SPEECH_MIN_DECISION_N = 20;

/** The count of score cells in a row of a table, after the id cell and the n cell. */
const SCORE_CELLS = 7;

export interface SpeechReportCondition {
  readonly id: string;
  /** The count of transcripts that the set needs for this condition. */
  readonly expected: number;
  /** The count of these transcripts that are in the cache. */
  readonly cached: number;
  /** The totals of the condition. `null` if `cached` is less than `expected`. */
  readonly summary: SpeechGroupSummary | null;
}

export interface SpeechReportInput {
  /** The command that makes the report, for example 'pnpm eval:speech --write'. */
  readonly command: string;
  readonly stt: { readonly provider: string; readonly model: string };
  readonly tts: { readonly provider: string; readonly model: string };
  /** The cache file, as a path from the repo root with '/'. */
  readonly cacheFile: string;
  readonly padMs: number;
  /** The count of clips of the set. */
  readonly clips: number;
  /** The clip conditions, in the sequence of the set. */
  readonly conditions: readonly SpeechReportCondition[];
  /** The TTS round trip. `null` if the set has no round-trip row. */
  readonly roundTrip: SpeechReportCondition | null;
}

function percent(k: number, n: number): string {
  return `${((k / n) * 100).toFixed(1)}%`;
}

/** `p% (errors/N words)` with 1 decimal, or `n/a` for N = 0. The percent can be above 100. */
export function formatSpeechWer(errors: number, referenceWords: number): string {
  return referenceWords === 0 ? "n/a" : `${percent(errors, referenceWords)} (${errors}/${referenceWords} words)`;
}

/** `k/n (p%)` with 1 decimal, or `n/a` for n = 0. */
export function formatSpeechRate(k: number, n: number): string {
  return n === 0 ? "n/a" : `${k}/${n} (${percent(k, n)})`;
}

/** `k/n`, or `n/a` for n = 0. */
export function formatSpeechCount(k: number, n: number): string {
  return n === 0 ? "n/a" : `${k}/${n}`;
}

const SCORE_HEADER = [
  "Corpus WER",
  "Transcript ID correct",
  "Transcript ID wrong",
  "Transcript ID missed",
  "App ID correct",
  "Transcript ID, none expected",
  "App ID, none expected",
] as const;

function tableLine(cells: readonly string[]): string {
  return `| ${cells.join(" | ")} |`;
}

function separatorLine(columns: number): string {
  return `|${Array.from({ length: columns }, () => "---").join("|")}|`;
}

/** The n cell and the 7 score cells of a condition or of the round trip. */
function scoreCells(condition: SpeechReportCondition): string[] {
  const summary = condition.summary;
  if (summary === null) {
    return [`${condition.cached} of ${condition.expected}`, ...Array.from({ length: SCORE_CELLS }, () => SPEECH_NOT_COMPLETE_CELL)];
  }
  return [
    String(summary.clips),
    formatSpeechWer(summary.errors, summary.referenceWords),
    formatSpeechRate(summary.idCorrect, summary.idClips),
    formatSpeechCount(summary.idWrong, summary.idClips),
    formatSpeechCount(summary.idMissed, summary.idClips),
    formatSpeechRate(summary.appIdCorrect, summary.idClips),
    formatSpeechCount(summary.spurious, summary.noIdClips),
    formatSpeechCount(summary.appSpurious, summary.noIdClips),
  ];
}

function allRows(input: SpeechReportInput): SpeechReportCondition[] {
  return input.roundTrip === null ? [...input.conditions] : [...input.conditions, input.roundTrip];
}

function headerList(input: SpeechReportInput): string[] {
  const rows = allRows(input);
  const cached = rows.reduce((total, row) => total + row.cached, 0);
  const expected = rows.reduce((total, row) => total + row.expected, 0);
  return [
    `- STT: \`${input.stt.provider}\`, model \`${input.stt.model}\`.`,
    `- TTS of the round trip: \`${input.tts.provider}\`, model \`${input.tts.model}\`.`,
    `- Set: ${input.clips} clips, ${input.conditions.length} conditions, ${input.roundTrip?.expected ?? 0} round-trip rows. Silence before and after each clip: ${input.padMs} ms.`,
    `- Cache file: \`${input.cacheFile}\`. Transcripts in the cache: ${cached} of ${expected}.`,
  ];
}

function warningLine(summary: SpeechGroupSummary | null | undefined, subject: string, unit: string): string[] {
  if (summary === null || summary === undefined || summary.idClips >= SPEECH_MIN_DECISION_N) {
    return [];
  }
  return [
    "",
    `Warning: the order-ID rates of ${subject} use n = ${summary.idClips} ${unit}. Do not use these rates for a decision.`,
  ];
}

function conditionsSection(input: SpeechReportInput): string[] {
  const firstSummary = input.conditions.find((condition) => condition.summary !== null)?.summary;
  return [
    "## Conditions",
    "",
    tableLine(["Condition", "Clips (n)", ...SCORE_HEADER]),
    separatorLine(SCORE_HEADER.length + 2),
    ...input.conditions.map((condition) => tableLine([condition.id, ...scoreCells(condition)])),
    ...warningLine(firstSummary, "each condition", "clips"),
  ];
}

function roundTripSection(roundTrip: SpeechReportCondition | null): string[] {
  if (roundTrip === null) {
    return ["## TTS round trip", "", "The set has no round-trip row."];
  }
  return [
    "## TTS round trip",
    "",
    tableLine(["Rows (n)", ...SCORE_HEADER]),
    separatorLine(SCORE_HEADER.length + 1),
    tableLine(scoreCells(roundTrip)),
    ...warningLine(roundTrip.summary, "the round trip", "rows"),
  ];
}

function termsSection(): string[] {
  return [
    "## Terms",
    "",
    "- Corpus WER: `(S + D + I) / N` for all transcripts of a row. S, D and I are the substitutions, deletions and insertions.",
    "- N is the count of reference words after normalization. The corpus WER can be above 100%.",
    "- An order ID is a token of 3 or more digits in the normalized transcript.",
    "- Transcript ID correct: the label has an order ID, and the transcript has exactly that ID. The n is the count of clips with a label ID.",
    "- Transcript ID wrong: the label has an order ID, and the transcript has a different ID or more than one ID.",
    "- Transcript ID missed: the label has an order ID, and the transcript has no ID.",
    "- App ID correct: the server function `extractOrderIdsFromUserText` gets exactly the label ID from the raw transcript.",
    "- Transcript ID, none expected: the clips with no label ID that have an ID in the transcript. The n is the count of clips with no label ID.",
    "- App ID, none expected: the clips with no label ID for which the server function gets an ID.",
    `- The cell \`${SPEECH_NOT_COMPLETE_CELL}\` shows that the cache does not have all transcripts of the row. The row gets no score.`,
    "- In a row that is not complete, the n cell shows `k of n`. k is the count of transcripts in the cache. n is the count that the set needs.",
    "- The round trip sends the label text to the TTS and the TTS audio to the STT. A WER above 0 can come from the TTS or from the STT.",
    "- A rate shows `k/n` and the percent. A count shows `k/n`. For n = 0, the cell shows `n/a`.",
  ];
}

function notRunSection(input: SpeechReportInput): string[] {
  return [
    SPEECH_NOT_RUN_LINE,
    "",
    ...headerList(input),
    "- A live run needs an API key. The live steps are in `packages/evals/speech/README.md`.",
  ];
}

/**
 * Writes the speech report as Markdown. The function is pure: it reads no file and no clock.
 * Equal inputs give equal text. If the cache has no transcript, the text says that the set was not run.
 */
export function renderSpeechReport(input: SpeechReportInput): string {
  const top = [
    "# Speech report",
    "",
    `This file is generated. Do not edit it by hand. To make it again, run \`${input.command}\`.`,
  ];
  const cached = allRows(input).reduce((total, row) => total + row.cached, 0);
  const sections =
    cached === 0
      ? [top, notRunSection(input)]
      : [top, headerList(input), conditionsSection(input), roundTripSection(input.roundTrip), termsSection()];
  return `${sections.map((section) => section.join("\n")).join("\n\n")}\n`;
}
