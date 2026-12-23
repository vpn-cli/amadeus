import { describe, expect, it } from "vitest";
import {
  scoreTranscript,
  SPEECH_ROUND_TRIP_CONDITION_ID,
  SPEECH_ROUND_TRIP_SPEAKER,
  type SpeechResultRow,
  summarizeSpeechResults,
} from "./score.js";

function result(
  itemId: string,
  conditionId: string,
  speaker: string,
  label: { readonly text: string; readonly orderId: string | null },
  transcript: string,
): SpeechResultRow {
  return { itemId, conditionId, speaker, score: scoreTranscript(label, transcript) };
}

const ORDER = { text: "order 1042", orderId: "1042" } as const;
const TIME = { text: "what time is it", orderId: null } as const;

const ROWS: readonly SpeechResultRow[] = [
  result("clip-a", "clean", "synthetic", ORDER, "order 1042"),
  result("clip-b", "clean", "human", TIME, "what time is it"),
  result("clip-a", "white-5db", "synthetic", ORDER, "order 1 0 4 2"),
  result("clip-b", "white-5db", "human", TIME, "what time is"),
];

describe("scoreTranscript", () => {
  it("gives the WER and the order-ID outcomes of one transcript", () => {
    const score = scoreTranscript(ORDER, "order 1043");
    expect(score.wer.substitutions).toBe(1);
    expect(score.wer.wer).toBe(0.5);
    expect(score.orderId.outcome).toBe("wrong");
    expect(score.orderId.appIds).toEqual(["1043"]);
  });
});

describe("summarizeSpeechResults", () => {
  it("groups by condition in the sequence of the first row", () => {
    expect(summarizeSpeechResults(ROWS).map((group) => group.key)).toEqual(["clean", "white-5db"]);
  });

  it("gives WER 0 and full ID accuracy for the clean group", () => {
    const [clean] = summarizeSpeechResults(ROWS);
    expect(clean).toEqual({
      key: "clean",
      clips: 2,
      referenceWords: 6,
      errors: 0,
      corpusWer: 0,
      exactClips: 2,
      idClips: 1,
      idCorrect: 1,
      idWrong: 0,
      idMissed: 0,
      idAccuracy: 1,
      noIdClips: 1,
      spurious: 0,
      appIdCorrect: 1,
      appIdAccuracy: 1,
      appSpurious: 0,
    });
  });

  it("gives WER 1/6 and app ID accuracy 0 when the app misses the spaced digits", () => {
    const noisy = summarizeSpeechResults(ROWS)[1];
    expect(noisy?.key).toBe("white-5db");
    expect(noisy?.errors).toBe(1);
    expect(noisy?.corpusWer).toBeCloseTo(1 / 6, 12);
    expect(noisy?.exactClips).toBe(1);
    expect(noisy?.idAccuracy).toBe(1);
    expect(noisy?.appIdAccuracy).toBe(0);
  });

  it("counts wrong, missed and spurious IDs", () => {
    const [group] = summarizeSpeechResults([
      result("a", "room-5db", "human", ORDER, "order 1043"),
      result("b", "room-5db", "human", ORDER, "my order"),
      result("c", "room-5db", "human", TIME, "order 2099"),
    ]);
    expect(group?.idClips).toBe(2);
    expect(group?.idWrong).toBe(1);
    expect(group?.idMissed).toBe(1);
    expect(group?.idCorrect).toBe(0);
    expect(group?.idAccuracy).toBe(0);
    expect(group?.noIdClips).toBe(1);
    expect(group?.spurious).toBe(1);
    expect(group?.appSpurious).toBe(1);
  });

  it("gives null ID ratios for a group with no ID rows", () => {
    const [group] = summarizeSpeechResults([result("b", "clean", "human", TIME, "what time is it")]);
    expect(group?.idAccuracy).toBeNull();
    expect(group?.appIdAccuracy).toBeNull();
  });

  it("gives an empty list for no rows", () => {
    expect(summarizeSpeechResults([])).toEqual([]);
  });

  it("accepts another group key", () => {
    const rows = [
      ...ROWS,
      result("rt-1", SPEECH_ROUND_TRIP_CONDITION_ID, SPEECH_ROUND_TRIP_SPEAKER, ORDER, "order one oh four two"),
    ];
    const groups = summarizeSpeechResults(rows, (row) => `${row.conditionId}/${row.speaker}`);
    expect(groups.map((group) => group.key)).toEqual([
      "clean/synthetic",
      "clean/human",
      "white-5db/synthetic",
      "white-5db/human",
      "tts-round-trip/tts",
    ]);
    expect(groups.every((group) => group.clips === 1)).toBe(true);
  });
});
