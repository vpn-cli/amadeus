import { readFile } from "node:fs/promises";
import { SileroVadAdapter } from "@amadeus/server/src/adapters/vad/silero.js";
import { DEFAULT_SEGMENTER_CONFIG } from "@amadeus/server/src/vad/segmenter.js";
import { DEFAULT_TURN_POLICY_CONFIG } from "@amadeus/server/src/vad/turn-policy.js";
import { beforeAll, describe, expect, it } from "vitest";
import { loadTurnTakingSet } from "./manifest.js";
import { scoreEndOfTurnWithPolicy, sweepTurnPolicy, textRulePoints, type TurnPolicyRow } from "./policy-sweep.js";
import { computeWindowProbabilities } from "./probabilities.js";
import { scoreEndOfTurn } from "./score.js";
import { END_SILENCE_GRID_MS, serverConfigFor, sweepEndOfTurn, type ClipInput } from "./sweep.js";

// Real Silero v6.3 (onnxruntime-node, through the server adapter) on the 5 committed fixture clips. No network.
// The tests assert relations and wide margins, not exact waits: a probability near a threshold can differ on Linux CI.

const clips: ClipInput[] = [];

beforeAll(async () => {
  const vad = new SileroVadAdapter();
  for (const entry of await loadTurnTakingSet()) {
    const { probabilities, durationMs } = await computeWindowProbabilities(new Uint8Array(await readFile(entry.wavPath)), vad);
    clips.push({ id: entry.id, background: entry.background, durationMs, truth: entry.truth, probabilities });
  }
}, 30_000);

function textRuleRow(rows: readonly TurnPolicyRow[], completeSilenceMs: number, incompleteSilenceMs: number): TurnPolicyRow | undefined {
  return rows.find(
    (row) =>
      row.detector === "text_rule" && row.completeSilenceMs === completeSilenceMs && row.incompleteSilenceMs === incompleteSilenceMs,
  );
}

describe("policy sweep on the turn-taking set with the real Silero model", () => {
  it("(a) with no score, the policy gives the result of the server segmenter for each clip and each endSilenceMs", () => {
    expect(clips).toHaveLength(5);
    for (const clip of clips) {
      for (const endSilenceMs of END_SILENCE_GRID_MS) {
        const policy = {
          ...DEFAULT_TURN_POLICY_CONFIG,
          endSilenceMs,
          completeSilenceMs: endSilenceMs,
          incompleteSilenceMs: endSilenceMs,
        };
        expect(
          scoreEndOfTurnWithPolicy(clip.truth, clip.probabilities, policy, null),
          `${clip.id} at ${endSilenceMs} ms`,
        ).toEqual(
          scoreEndOfTurn(clip.truth, clip.probabilities, serverConfigFor(endSilenceMs, DEFAULT_SEGMENTER_CONFIG.offsetThreshold)),
        );
      }
    }
  });

  it("(b) row 0 (the fixed wait) is equal to the default row of the segmenter sweep", () => {
    const row0 = sweepTurnPolicy(clips)[0];
    const defaultRow = sweepEndOfTurn(clips).find((row) => row.isDefault);

    expect(row0?.detector).toBe("none");
    expect(defaultRow).toBeDefined();
    for (const field of [
      "pausesCut",
      "pauses",
      "turnsCut",
      "turns",
      "inLabelCutoffs",
      "waitMedianMs",
      "waitP90Ms",
      "waitN",
      "missedEnds",
    ] as const) {
      expect(row0?.[field], field).toBe(defaultRow?.[field]);
    }
  });

  it("(c) the row (256, 2048) cuts no pause and no turn, misses no end, and has a shorter wait median than row 0", () => {
    const rows = sweepTurnPolicy(clips);
    const row0 = rows[0];
    const row = textRuleRow(rows, 256, 2048);

    expect(row).toMatchObject({ pausesCut: 0, turnsCut: 0, missedEnds: 0 });
    expect(row?.waitMedianMs).toEqual(expect.any(Number));
    expect(row0?.waitMedianMs).toEqual(expect.any(Number));
    expect(row?.waitMedianMs ?? Number.POSITIVE_INFINITY).toBeLessThan(row0?.waitMedianMs ?? Number.NEGATIVE_INFINITY);
    expect(row?.waitMedianChangeMs ?? 0).toBeLessThan(0);
  });

  it("(d) gives 7 text-rule points: the pause of mid-pause is a dangling word, and the 4 turn ends of speech-normal are complete", () => {
    const points = textRulePoints(clips);
    const pauses = points.filter((point) => point.kind === "pause");

    expect(points).toHaveLength(7);
    expect(pauses).toHaveLength(1);
    expect(pauses[0]).toMatchObject({
      clipId: "mid-pause",
      beforeLabel: 2,
      afterLabel: 3,
      transcript: "My order number is",
      rule: "dangling_word",
      score: 0,
    });
    expect(points.filter((point) => point.clipId === "speech-normal").map((point) => point.rule)).toEqual([
      "terminal_punctuation",
      "terminal_punctuation",
      "terminal_punctuation",
      "terminal_punctuation",
    ]);
  });
});
