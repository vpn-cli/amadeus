// Locked contract test of run 20261224-0232-speech, subtask S4. The verifier wrote it before the code.
// Do not change this file. It tests the rules F-1 to F-13 of the plan with the inputs A and B of the criteria.
import { describe, expect, it } from "vitest";
import type { SpeechGroupSummary } from "./score.js";
import {
  formatSpeechCount,
  formatSpeechRate,
  formatSpeechWer,
  renderSpeechReport,
  SPEECH_MIN_DECISION_N,
  SPEECH_NOT_COMPLETE_CELL,
  SPEECH_NOT_RUN_LINE,
  type SpeechReportCondition,
  type SpeechReportInput,
} from "./speech-report.js";

interface Counts {
  readonly clips: number;
  readonly referenceWords: number;
  readonly errors: number;
  readonly idClips: number;
  readonly idCorrect: number;
  readonly idWrong: number;
  readonly idMissed: number;
  readonly noIdClips: number;
  readonly spurious: number;
  readonly appIdCorrect: number;
  readonly appSpurious: number;
}

function summary(key: string, counts: Counts): SpeechGroupSummary {
  const ratio = (k: number, n: number): number | null => (n === 0 ? null : k / n);
  return {
    key,
    ...counts,
    corpusWer: ratio(counts.errors, counts.referenceWords),
    exactClips: counts.errors === 0 ? counts.clips : 0,
    idAccuracy: ratio(counts.idCorrect, counts.idClips),
    appIdAccuracy: ratio(counts.appIdCorrect, counts.idClips),
  };
}

const CLEAN: Counts = {
  clips: 3,
  referenceWords: 8,
  errors: 0,
  idClips: 1,
  idCorrect: 1,
  idWrong: 0,
  idMissed: 0,
  noIdClips: 2,
  spurious: 0,
  appIdCorrect: 1,
  appSpurious: 0,
};
const WHITE: Counts = { ...CLEAN, errors: 2, appIdCorrect: 0 };
const ROUND_TRIP: Counts = {
  clips: 1,
  referenceWords: 4,
  errors: 1,
  idClips: 1,
  idCorrect: 0,
  idWrong: 1,
  idMissed: 0,
  noIdClips: 0,
  spurious: 0,
  appIdCorrect: 0,
  appSpurious: 0,
};

const CONDITION_IDS = ["clean", "white-20db", "white-10db", "white-5db", "room-20db", "room-10db", "room-5db"];

const INPUT_A: SpeechReportInput = {
  command: "pnpm eval:speech --write",
  stt: { provider: "deepgram", model: "nova-3" },
  tts: { provider: "deepgram", model: "aura-2-phoebe-en" },
  cacheFile: "packages/evals/speech/transcripts/deepgram--nova-3.json",
  padMs: 250,
  clips: 27,
  conditions: CONDITION_IDS.map((id) => ({ id, expected: 27, cached: 0, summary: null })),
  roundTrip: { id: "tts-round-trip", expected: 7, cached: 0, summary: null },
};

function inputB(change: { white?: SpeechReportCondition; roundTrip?: SpeechReportCondition | null; idClips?: number } = {}): SpeechReportInput {
  const withId = (counts: Counts): Counts => (change.idClips === undefined ? counts : { ...counts, idClips: change.idClips });
  return {
    command: "pnpm eval:speech --write",
    stt: { provider: "fake-stt", model: "m1" },
    tts: { provider: "fake-tts", model: "v1" },
    cacheFile: "packages/evals/speech/transcripts/fake-stt--m1.json",
    padMs: 250,
    clips: 3,
    conditions: [
      { id: "clean", expected: 3, cached: 3, summary: summary("clean", withId(CLEAN)) },
      change.white ?? { id: "white-10db", expected: 3, cached: 3, summary: summary("white-10db", withId(WHITE)) },
    ],
    roundTrip:
      change.roundTrip === undefined
        ? { id: "tts-round-trip", expected: 1, cached: 1, summary: summary("tts-round-trip", withId(ROUND_TRIP)) }
        : change.roundTrip,
  };
}

const CONDITIONS_HEADER =
  "| Condition | Clips (n) | Corpus WER | Transcript ID correct | Transcript ID wrong | Transcript ID missed | App ID correct | Transcript ID, none expected | App ID, none expected |";
const ROUND_TRIP_HEADER =
  "| Rows (n) | Corpus WER | Transcript ID correct | Transcript ID wrong | Transcript ID missed | App ID correct | Transcript ID, none expected | App ID, none expected |";
const CLEAN_ROW = "| clean | 3 | 0.0% (0/8 words) | 1/1 (100.0%) | 0/1 | 0/1 | 1/1 (100.0%) | 0/2 | 0/2 |";
const WHITE_ROW = "| white-10db | 3 | 25.0% (2/8 words) | 1/1 (100.0%) | 0/1 | 0/1 | 0/1 (0.0%) | 0/2 | 0/2 |";
const ROUND_TRIP_ROW = "| 1 | 25.0% (1/4 words) | 0/1 (0.0%) | 1/1 | 0/1 | 0/1 (0.0%) | n/a | n/a |";
const LINE_3 = "This file is generated. Do not edit it by hand. To make it again, run `pnpm eval:speech --write`.";

const CONTRACTION =
  /\b[A-Za-z]+n['\u2019]t\b|\b[A-Za-z]+['\u2019](?:re|ve|ll|d|m)\b|\b(?:it|that|there|here|what|who|where|how|let|he|she)['\u2019]s\b/i;
const BANNED =
  /\b(?:ensur(?:e|es|ed|ing)|verif(?:y|ies|ied|ying)|utiliz(?:e|es|ed|ing)|leverag(?:e|es|ed|ing)|commenc(?:e|es|ed|ing)|initiat(?:e|es|ed|ing)|terminat(?:e|es|ed|ing)|facilitat(?:e|es|ed|ing)|perform(?:s|ed|ing)?)\b/i;

/** The sentences of the text that is not a table line. An inline code span counts as 1 word. */
function longSentences(text: string): string[] {
  const found: string[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("|")) {
      continue;
    }
    const plain = trimmed
      .replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)+/, "")
      .replace(/`[^`]*`/g, "CODE")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
    for (const sentence of plain.split(/(?<=[.?!])\s+/)) {
      const words = sentence.split(/\s+/).filter((token) => /[\p{L}\p{N}]/u.test(token)).length;
      if (words > 25) {
        found.push(`${words} words: ${sentence}`);
      }
    }
  }
  return found;
}

/** The lines of the text without code spans and without table lines, for the word checks. */
function proseWithoutCode(text: string): string {
  return text
    .split("\n")
    .filter((line) => !line.trim().startsWith("|"))
    .map((line) => line.replace(/`[^`]*`/g, " "))
    .join("\n");
}

function sectionLines(lines: readonly string[], heading: string): string[] {
  const start = lines.indexOf(heading);
  if (start < 0) {
    return [];
  }
  const next = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  return lines.slice(start + 1, next < 0 ? lines.length : next);
}

describe("renderSpeechReport (contract)", () => {
  it("contract: formats a WER, a rate and a count, and n = 0 as n/a", () => {
    expect(formatSpeechWer(2, 8)).toBe("25.0% (2/8 words)");
    expect(formatSpeechWer(0, 8)).toBe("0.0% (0/8 words)");
    expect(formatSpeechWer(9, 8)).toBe("112.5% (9/8 words)");
    expect(formatSpeechWer(0, 0)).toBe("n/a");
    expect(formatSpeechRate(1, 1)).toBe("1/1 (100.0%)");
    expect(formatSpeechRate(5, 6)).toBe("5/6 (83.3%)");
    expect(formatSpeechRate(0, 0)).toBe("n/a");
    expect(formatSpeechCount(0, 2)).toBe("0/2");
    expect(formatSpeechCount(0, 0)).toBe("n/a");
    expect(SPEECH_NOT_RUN_LINE).toBe("The speech set was not run.");
    expect(SPEECH_NOT_COMPLETE_CELL).toBe("not complete");
    expect(SPEECH_MIN_DECISION_N).toBe(20);
  });

  it("contract: says that the speech set was not run when the cache has no transcript (input A)", () => {
    const text = renderSpeechReport(INPUT_A);
    const lines = text.split("\n");
    expect(lines[0]).toBe("# Speech report");
    expect(lines[1]).toBe("");
    expect(lines[2]).toBe(LINE_3);
    expect(lines).toContain("The speech set was not run.");
    const header = [
      "- STT: `deepgram`, model `nova-3`.",
      "- TTS of the round trip: `deepgram`, model `aura-2-phoebe-en`.",
      "- Set: 27 clips, 7 conditions, 7 round-trip rows. Silence before and after each clip: 250 ms.",
      "- Cache file: `packages/evals/speech/transcripts/deepgram--nova-3.json`. Transcripts in the cache: 0 of 196.",
    ];
    const at = header.map((line) => lines.indexOf(line));
    at.forEach((index) => expect(index).toBeGreaterThan(2));
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(at[1]).toBe((at[0] ?? 0) + 1);
    expect(at[2]).toBe((at[0] ?? 0) + 2);
    expect(at[3]).toBe((at[0] ?? 0) + 3);
    expect(lines.indexOf("The speech set was not run.")).toBeLessThan(at[0] ?? -1);
    expect(lines.some((line, index) => index > (at[3] ?? 0) && line.startsWith("- ") && line.includes("packages/evals/speech/README.md"))).toBe(
      true,
    );
    expect(lines.filter((line) => line.startsWith("|"))).toEqual([]);
    expect(text.includes("%")).toBe(false);
    expect(lines.filter((line) => line.startsWith("##"))).toEqual([]);
    expect(lines.filter((line) => line.startsWith("#"))).toEqual(["# Speech report"]);
  });

  it("contract: gives one table row for each condition with its n, and the TTS round trip its own table (input B)", () => {
    const text = renderSpeechReport(inputB());
    const lines = text.split("\n");
    expect(lines).not.toContain("The speech set was not run.");
    expect(lines).toContain(
      "- Cache file: `packages/evals/speech/transcripts/fake-stt--m1.json`. Transcripts in the cache: 7 of 7.",
    );
    expect(lines).toContain("- Set: 3 clips, 2 conditions, 1 round-trip rows. Silence before and after each clip: 250 ms.");
    const headings = lines.filter((line) => line.startsWith("## "));
    expect(headings).toEqual(["## Conditions", "## TTS round trip", "## Terms"]);

    const conditions = sectionLines(lines, "## Conditions");
    expect(conditions).toContain(CONDITIONS_HEADER);
    expect(conditions).toContain(CLEAN_ROW);
    expect(conditions).toContain(WHITE_ROW);
    expect(conditions.indexOf(CLEAN_ROW)).toBeLessThan(conditions.indexOf(WHITE_ROW));
    expect(conditions).toContain(
      "Warning: the order-ID rates of each condition use n = 1 clips. Do not use these rates for a decision.",
    );

    const roundTrip = sectionLines(lines, "## TTS round trip");
    expect(roundTrip).toContain(ROUND_TRIP_HEADER);
    expect(roundTrip).toContain(ROUND_TRIP_ROW);
    expect(roundTrip).toContain("Warning: the order-ID rates of the round trip use n = 1 rows. Do not use these rates for a decision.");

    const terms = sectionLines(lines, "## Terms");
    expect(terms.some((line) => line.startsWith("- "))).toBe(true);
    expect(terms.join("\n")).toContain("not complete");
    expect(terms.join("\n")).toContain("extractOrderIdsFromUserText");

    const twenty = renderSpeechReport(inputB({ idClips: 20 }));
    expect(twenty.split("\n").filter((line) => line.startsWith("Warning:"))).toEqual([]);
  });

  it("contract: gives no score for a condition that is not complete, and a line for no round-trip row", () => {
    const partial = renderSpeechReport(inputB({ white: { id: "white-10db", expected: 3, cached: 2, summary: null } }));
    const lines = partial.split("\n");
    expect(lines).toContain(
      "| white-10db | 2 of 3 | not complete | not complete | not complete | not complete | not complete | not complete | not complete |",
    );
    expect(lines).toContain(CLEAN_ROW);
    expect(lines).toContain("- Cache file: `packages/evals/speech/transcripts/fake-stt--m1.json`. Transcripts in the cache: 6 of 7.");

    const partialRoundTrip = renderSpeechReport(inputB({ roundTrip: { id: "tts-round-trip", expected: 1, cached: 0, summary: null } }));
    expect(partialRoundTrip.split("\n")).toContain(
      "| 0 of 1 | not complete | not complete | not complete | not complete | not complete | not complete | not complete |",
    );

    const noRoundTrip = renderSpeechReport(inputB({ roundTrip: null }));
    const section = sectionLines(noRoundTrip.split("\n"), "## TTS round trip");
    expect(section).toContain("The set has no round-trip row.");
    expect(section.filter((line) => line.startsWith("|"))).toEqual([]);
  });

  it("contract: keeps the form of the text, each sentence to 25 words, and no contraction, for inputs A and B", () => {
    for (const input of [INPUT_A, inputB()]) {
      const text = renderSpeechReport(input);
      expect(text.startsWith("# Speech report\n")).toBe(true);
      expect(text.split("\n")[2]).toBe(LINE_3);
      expect(text.endsWith("\n")).toBe(true);
      expect(text.endsWith("\n\n")).toBe(false);
      expect(text.includes("\r")).toBe(false);
      expect(renderSpeechReport(input)).toBe(text);
      expect(longSentences(text)).toEqual([]);
      const prose = proseWithoutCode(text);
      expect(CONTRACTION.exec(prose)?.[0] ?? null).toBeNull();
      expect(BANNED.exec(prose)?.[0] ?? null).toBeNull();
      const spans = [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? "");
      expect(spans.filter((span) => span.includes("pnpm") && span.includes("--live"))).toEqual([]);
    }
  });
});
