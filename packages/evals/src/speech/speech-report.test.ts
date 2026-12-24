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

type Counts = Omit<SpeechGroupSummary, "key" | "corpusWer" | "exactClips" | "idAccuracy" | "appIdAccuracy">;

function summary(key: string, counts: Counts): SpeechGroupSummary {
  const ratio = (k: number, n: number): number | null => (n === 0 ? null : k / n);
  return {
    key,
    ...counts,
    corpusWer: ratio(counts.errors, counts.referenceWords),
    exactClips: 0,
    idAccuracy: ratio(counts.idCorrect, counts.idClips),
    appIdAccuracy: ratio(counts.appIdCorrect, counts.idClips),
  };
}

const BASE: Counts = {
  clips: 4,
  referenceWords: 20,
  errors: 3,
  idClips: 3,
  idCorrect: 2,
  idWrong: 1,
  idMissed: 0,
  noIdClips: 1,
  spurious: 1,
  appIdCorrect: 1,
  appSpurious: 0,
};

function condition(id: string, counts: Counts | null, expected = 4, cached = expected): SpeechReportCondition {
  return { id, expected, cached, summary: counts === null ? null : summary(id, counts) };
}

function input(change: Partial<SpeechReportInput> = {}): SpeechReportInput {
  return {
    command: "pnpm eval:speech --write",
    stt: { provider: "fake-stt", model: "m1" },
    tts: { provider: "fake-tts", model: "v1" },
    cacheFile: "packages/evals/speech/transcripts/fake-stt--m1.json",
    padMs: 250,
    clips: 4,
    conditions: [condition("clean", BASE), condition("room-5db", { ...BASE, errors: 25, idCorrect: 0, idMissed: 3, idWrong: 0 })],
    roundTrip: condition("tts-round-trip", { ...BASE, clips: 2, referenceWords: 6, errors: 0, idClips: 2, idCorrect: 2, idWrong: 0, noIdClips: 0, spurious: 0, appIdCorrect: 2 }, 2),
    ...change,
  };
}

function notRunInput(): SpeechReportInput {
  return input({
    conditions: [condition("clean", null, 4, 0), condition("room-5db", null, 4, 0)],
    roundTrip: condition("tts-round-trip", null, 2, 0),
  });
}

function section(text: string, heading: string): string[] {
  const lines = text.split("\n");
  const start = lines.indexOf(heading);
  const end = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  return start < 0 ? [] : lines.slice(start + 1, end < 0 ? lines.length : end);
}

/** Counts the words of each sentence outside the table lines. A code span is 1 word. */
function sentenceLengths(text: string): number[] {
  const lengths: number[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("|")) {
      continue;
    }
    const plain = trimmed.replace(/^(?:#+\s+|-\s+)/, "").replace(/`[^`]*`/g, "CODE");
    for (const sentence of plain.split(/(?<=[.?!])\s+/)) {
      lengths.push(sentence.split(/\s+/).filter((token) => /[\p{L}\p{N}]/u.test(token)).length);
    }
  }
  return lengths;
}

describe("renderSpeechReport", () => {
  it("says that the speech set was not run when the cache has no transcript", () => {
    const text = renderSpeechReport(notRunInput());
    const lines = text.split("\n");
    expect(lines.slice(0, 3)).toEqual([
      "# Speech report",
      "",
      "This file is generated. Do not edit it by hand. To make it again, run `pnpm eval:speech --write`.",
    ]);
    const notRun = lines.indexOf(SPEECH_NOT_RUN_LINE);
    const cacheLine = lines.indexOf(
      "- Cache file: `packages/evals/speech/transcripts/fake-stt--m1.json`. Transcripts in the cache: 0 of 10.",
    );
    expect(notRun).toBeGreaterThan(2);
    expect(cacheLine).toBeGreaterThan(notRun);
    expect(lines).toContain("- Set: 4 clips, 2 conditions, 2 round-trip rows. Silence before and after each clip: 250 ms.");
    expect(lines[cacheLine + 1]).toMatch(/^- .*API key.*`packages\/evals\/speech\/README\.md`/);
    expect(lines.filter((line) => line.startsWith("|"))).toEqual([]);
    expect(lines.filter((line) => line.startsWith("#"))).toEqual(["# Speech report"]);
    expect(text).not.toContain("%");
    expect(text).not.toContain(SPEECH_NOT_COMPLETE_CELL);
  });

  it("gives one table row for each condition with its n", () => {
    const text = renderSpeechReport(input());
    expect(text.split("\n").filter((line) => line.startsWith("## "))).toEqual(["## Conditions", "## TTS round trip", "## Terms"]);
    expect(text).not.toContain(SPEECH_NOT_RUN_LINE);
    const lines = section(text, "## Conditions");
    expect(lines.filter((line) => line.startsWith("|"))).toEqual([
      "| Condition | Clips (n) | Corpus WER | Transcript ID correct | Transcript ID wrong | Transcript ID missed | App ID correct | Transcript ID, none expected | App ID, none expected |",
      "|---|---|---|---|---|---|---|---|---|",
      // Hand values: 3/20 = 15.0%, 2/3 = 66.7%, 1/3 = 33.3%.
      "| clean | 4 | 15.0% (3/20 words) | 2/3 (66.7%) | 1/3 | 0/3 | 1/3 (33.3%) | 1/1 | 0/1 |",
      // Hand values: 25/20 = 125.0%, 0/3 = 0.0%.
      "| room-5db | 4 | 125.0% (25/20 words) | 0/3 (0.0%) | 0/3 | 3/3 | 1/3 (33.3%) | 1/1 | 0/1 |",
    ]);
    expect(lines).toContain("Warning: the order-ID rates of each condition use n = 3 clips. Do not use these rates for a decision.");
    expect(text.split("\n")).toContain(
      "- Cache file: `packages/evals/speech/transcripts/fake-stt--m1.json`. Transcripts in the cache: 10 of 10.",
    );
  });

  it("gives the TTS round trip its own table", () => {
    const text = renderSpeechReport(input());
    const lines = section(text, "## TTS round trip");
    expect(lines.filter((line) => line.startsWith("|"))).toEqual([
      "| Rows (n) | Corpus WER | Transcript ID correct | Transcript ID wrong | Transcript ID missed | App ID correct | Transcript ID, none expected | App ID, none expected |",
      "|---|---|---|---|---|---|---|---|",
      "| 2 | 0.0% (0/6 words) | 2/2 (100.0%) | 0/2 | 0/2 | 2/2 (100.0%) | n/a | n/a |",
    ]);
    expect(lines).toContain("Warning: the order-ID rates of the round trip use n = 2 rows. Do not use these rates for a decision.");
    expect(section(text, "## Conditions").some((line) => line.includes("tts-round-trip"))).toBe(false);

    const noRoundTrip = renderSpeechReport(input({ roundTrip: null }));
    expect(section(noRoundTrip, "## TTS round trip").filter((line) => line !== "")).toEqual(["The set has no round-trip row."]);
    expect(noRoundTrip).toContain("- Set: 4 clips, 2 conditions, 0 round-trip rows.");
    expect(noRoundTrip).toContain("Transcripts in the cache: 8 of 8.");

    const many = { ...BASE, idClips: SPEECH_MIN_DECISION_N, idCorrect: 20, idWrong: 0 };
    const enough = renderSpeechReport(
      input({ conditions: [condition("clean", many)], roundTrip: condition("tts-round-trip", many) }),
    );
    expect(enough.split("\n").filter((line) => line.startsWith("Warning:"))).toEqual([]);
  });

  it("gives no score for a condition that is not complete", () => {
    const full = renderSpeechReport(input());
    const cleanRow = "| clean | 4 | 15.0% (3/20 words) | 2/3 (66.7%) | 1/3 | 0/3 | 1/3 (33.3%) | 1/1 | 0/1 |";
    const text = renderSpeechReport(
      input({
        conditions: [condition("clean", BASE), condition("room-5db", null, 4, 3)],
        roundTrip: condition("tts-round-trip", null, 2, 1),
      }),
    );
    const lines = text.split("\n");
    expect(full.split("\n")).toContain(cleanRow);
    expect(lines).toContain(cleanRow);
    expect(lines).toContain(
      "| room-5db | 3 of 4 | not complete | not complete | not complete | not complete | not complete | not complete | not complete |",
    );
    expect(lines).toContain("| 1 of 2 | not complete | not complete | not complete | not complete | not complete | not complete | not complete |");
    expect(lines).toContain("- Cache file: `packages/evals/speech/transcripts/fake-stt--m1.json`. Transcripts in the cache: 8 of 10.");
    // The round trip has no summary, so it has no warning line.
    expect(section(text, "## TTS round trip").filter((line) => line.startsWith("Warning:"))).toEqual([]);

    // The warning uses the first condition with a summary.
    const firstMissing = renderSpeechReport(
      input({ conditions: [condition("clean", null, 4, 2), condition("room-5db", { ...BASE, idClips: 5 })] }),
    );
    expect(firstMissing).toContain("Warning: the order-ID rates of each condition use n = 5 clips.");
  });

  it("formats a rate with n = 0 as n/a", () => {
    expect(formatSpeechRate(0, 0)).toBe("n/a");
    expect(formatSpeechCount(0, 0)).toBe("n/a");
    expect(formatSpeechWer(0, 0)).toBe("n/a");
    expect(formatSpeechRate(2, 3)).toBe("2/3 (66.7%)");
    expect(formatSpeechRate(0, 4)).toBe("0/4 (0.0%)");
    expect(formatSpeechCount(3, 7)).toBe("3/7");
    expect(formatSpeechWer(1, 3)).toBe("33.3% (1/3 words)");
    expect(formatSpeechWer(30, 8)).toBe("375.0% (30/8 words)");

    const noIds = renderSpeechReport(
      input({
        conditions: [condition("clean", { ...BASE, referenceWords: 0, errors: 0, idClips: 0, idCorrect: 0, idWrong: 0, appIdCorrect: 0 })],
      }),
    );
    expect(noIds.split("\n")).toContain("| clean | 4 | n/a | n/a | n/a | n/a | n/a | 1/1 | 0/1 |");
  });

  it("keeps each sentence to a maximum of 25 words", () => {
    for (const each of [notRunInput(), input(), input({ roundTrip: null })]) {
      const text = renderSpeechReport(each);
      expect(Math.max(...sentenceLengths(text))).toBeLessThanOrEqual(25);
      expect(text.endsWith("\n")).toBe(true);
      expect(text.endsWith("\n\n")).toBe(false);
      expect(text).not.toContain("\r");
      expect(text).not.toMatch(/n't\b|'(?:re|ve|ll|d|m)\b/);
      expect(renderSpeechReport(each)).toBe(text);
    }
  });
});
