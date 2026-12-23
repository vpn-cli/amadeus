import type { VadLabel } from "@amadeus/server/src/adapters/fakes/fake-vad.js";
import { VadHysteresisSegmenter } from "@amadeus/server/src/vad/segmenter.js";
import { describe, expect, it } from "vitest";
import { clientBargeInTriggers } from "./barge-in-rule.js";
import { buildClipTruth, type BackgroundKind, type TurnTakingClipEntry } from "./manifest.js";
import { WINDOW_MS } from "./score.js";
import {
  clientConfigFor,
  clipSummary,
  END_SILENCE_GRID_MS,
  MIN_SPEECH_GRID_MS,
  OFFSET_THRESHOLD_GRID,
  POSITIVE_THRESHOLD_GRID,
  serverConfigFor,
  sweepBargeIn,
  sweepEndOfTurn,
  type ClipInput,
} from "./sweep.js";

function label(index: number, startMs: number, endMs: number, text = `label_${index}`): VadLabel {
  return { index, startMs, endMs, text };
}

function probabilitiesOf(voiced: readonly (readonly [number, number])[], windowCount: number): number[] {
  return Array.from({ length: windowCount }, (_, k) => {
    const start = k * WINDOW_MS;
    return voiced.some(([from, to]) => start < to && start + WINDOW_MS > from) ? 0.9 : 0.05;
  });
}

function clip(
  id: string,
  background: BackgroundKind,
  labels: readonly VadLabel[],
  voiced: readonly (readonly [number, number])[],
  entry: Pick<TurnTakingClipEntry, "turns" | "acks"> = {},
  events: readonly VadLabel[] = [],
  windowCount = 250,
): ClipInput {
  return {
    id,
    background,
    durationMs: windowCount * WINDOW_MS,
    truth: buildClipTruth(entry, labels, events),
    probabilities: probabilitiesOf(voiced, windowCount),
  };
}

// One turn with an 800 ms pause (windows 32 to 62 and 88 to 118), and one short turn.
const PAUSE_CLIP = clip(
  "pause",
  "room",
  [label(1, 1024, 2016), label(2, 2816, 3808), label(3, 6016, 7008)],
  [
    [1024, 2016],
    [2816, 3808],
    [6016, 7008],
  ],
  { turns: [[1, 2], [3]] },
);

// No label. A burst at 2016 to 2816 ms, and a cough event on it.
const COUGH_CLIP = clip("cough", "cough", [], [[2016, 2816]], {}, [label(1, 2016, 2816, "cough")]);

// No label. A burst at 4000 to 4800 ms with no event: a background trigger.
const NOISE_CLIP = clip("noise", "noise", [], [[4000, 4800]]);

const CLIPS = [PAUSE_CLIP, COUGH_CLIP, NOISE_CLIP];

describe("sweepEndOfTurn", () => {
  const rows = sweepEndOfTurn(CLIPS);

  it("gives 36 rows, in the sequence of offsetThreshold and then endSilenceMs", () => {
    expect(rows).toHaveLength(36);
    expect(rows.slice(0, 2).map((row) => [row.offsetThreshold, row.endSilenceMs])).toEqual([
      [0.2, 256],
      [0.2, 320],
    ]);
    expect(rows.at(-1)).toMatchObject({ offsetThreshold: 0.5, endSilenceMs: 2048, effectiveEndSilenceMs: 2048 });
  });

  it("has exactly one default row (550, 0.35) with a median change of 0", () => {
    const defaults = rows.filter((row) => row.isDefault);

    expect(defaults).toHaveLength(1);
    expect(defaults[0]).toMatchObject({ endSilenceMs: 550, effectiveEndSilenceMs: 576, offsetThreshold: 0.35 });
    expect(defaults[0]?.waitMedianChangeMs).toBe(0);
  });

  it("adds the counts of all clips", () => {
    const row = rows.find((candidate) => candidate.isDefault);

    expect(row).toMatchObject({
      pausesCut: 1,
      pauses: 1,
      turnsCut: 1,
      turns: 2,
      inLabelCutoffs: 0,
      waitMedianMs: 576,
      waitP90Ms: 576,
      waitN: 2,
      missedEnds: 0,
      serverFalseOnsets: 2,
    });
    expect(row?.pauseOutcomes).toEqual([
      { clipId: "pause", turn: 1, beforeLabel: 1, afterLabel: 2, lengthMs: 800, cut: true },
    ]);
  });

  it("gives the median change against the default row", () => {
    const row = rows.find((candidate) => candidate.offsetThreshold === 0.35 && candidate.endSilenceMs === 1024);

    expect(row).toMatchObject({ pausesCut: 0, waitMedianMs: 1024, waitMedianChangeMs: 1024 - 576 });
  });

  it("gives null for the median change when the grid has no default row", () => {
    const [row] = sweepEndOfTurn(CLIPS, { endSilenceMs: [1024], offsetThreshold: [0.35] });

    expect(row?.isDefault).toBe(false);
    expect(row?.waitMedianChangeMs).toBeNull();
  });

  it("gives only valid server configs", () => {
    for (const offsetThreshold of OFFSET_THRESHOLD_GRID) {
      for (const endSilenceMs of END_SILENCE_GRID_MS) {
        expect(() => new VadHysteresisSegmenter(serverConfigFor(endSilenceMs, offsetThreshold))).not.toThrow();
      }
    }
  });
});

describe("sweepBargeIn", () => {
  const rows = sweepBargeIn(CLIPS);

  it("gives 12 rows, in the sequence of the positive threshold and then minSpeechMs", () => {
    expect(rows).toHaveLength(12);
    expect(rows.slice(0, 2).map((row) => [row.positiveSpeechThreshold, row.minSpeechMs])).toEqual([
      [0.5, 96],
      [0.5, 160],
    ]);
  });

  it("has exactly one default row (0.65, 96)", () => {
    const defaults = rows.filter((row) => row.isDefault);

    expect(defaults).toHaveLength(1);
    expect(defaults[0]).toMatchObject({ positiveSpeechThreshold: 0.65, minSpeechMs: 96 });
  });

  it("adds the counts of all clips, for each event kind and each background kind", () => {
    const row = rows.find((candidate) => candidate.isDefault);

    expect(row).toMatchObject({
      turnsHit: 2,
      turns: 2,
      onsetDelayMedianMs: 96,
      onsetDelayP90Ms: 96,
      onsetDelayN: 2,
      acksTriggered: 0,
      acks: 0,
    });
    expect(row?.events.cough).toEqual({ k: 1, n: 1 });
    expect(row?.events.echo).toEqual({ k: 0, n: 0 });
    expect(row?.background.noise).toEqual({ triggers: 1, backgroundMs: 8000 });
    expect(row?.background.cough).toEqual({ triggers: 0, backgroundMs: 8000 - 800 });
    expect(row?.background.room).toEqual({ triggers: 0, backgroundMs: 8000 - 992 * 3 });
    expect(row?.background.echo).toEqual({ triggers: 0, backgroundMs: 0 });
  });

  it("gives only valid client configs", () => {
    for (const positive of POSITIVE_THRESHOLD_GRID) {
      for (const minSpeechMs of MIN_SPEECH_GRID_MS) {
        expect(() => clientBargeInTriggers([0.9], clientConfigFor(positive, minSpeechMs))).not.toThrow();
      }
    }
  });
});

describe("clipSummary", () => {
  it("gives the counts of one clip", () => {
    expect(clipSummary(PAUSE_CLIP)).toEqual({
      id: "pause",
      background: "room",
      durationMs: 8000,
      speechLabels: 3,
      turns: 2,
      pauses: 1,
      acks: 0,
      events: 0,
    });
  });
});
