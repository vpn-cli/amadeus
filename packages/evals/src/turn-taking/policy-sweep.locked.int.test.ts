// Locked contract test of run 20261224-0212-eot, subtask S3. The verifier wrote it from the plan.
// Do not change this file. If it is wrong, report a dispute.
// Real Silero v6.3 (onnxruntime-node, through the server adapter) on the 5 committed fixture clips. No network.
import { readFile } from "node:fs/promises";
import { SileroVadAdapter } from "@amadeus/server/src/adapters/vad/silero.js";
import { DEFAULT_SEGMENTER_CONFIG } from "@amadeus/server/src/vad/segmenter.js";
import { DEFAULT_TURN_POLICY_CONFIG } from "@amadeus/server/src/vad/turn-policy.js";
import { beforeAll, describe, expect, it } from "vitest";
import { loadTurnTakingSet } from "./manifest.js";
import { scoreEndOfTurnWithPolicy, sweepTurnPolicy, textRulePoints } from "./policy-sweep.js";
import { computeWindowProbabilities } from "./probabilities.js";
import { scoreEndOfTurn } from "./score.js";
import { END_SILENCE_GRID_MS, serverConfigFor, sweepEndOfTurn, type ClipInput } from "./sweep.js";

const clips: ClipInput[] = [];

beforeAll(async () => {
  const vad = new SileroVadAdapter();
  for (const entry of await loadTurnTakingSet()) {
    const { probabilities, durationMs } = await computeWindowProbabilities(new Uint8Array(await readFile(entry.wavPath)), vad);
    clips.push({ id: entry.id, background: entry.background, durationMs, truth: entry.truth, probabilities });
  }
}, 30_000);

describe("policy sweep (locked) on the turn-taking set with the real Silero model", () => {
  it("loads the 5 clips", () => {
    expect(clips).toHaveLength(5);
  });

  it("with no score, the policy is equal to the server segmenter for each clip and each endSilenceMs of the grid", () => {
    const different: string[] = [];
    for (const clip of clips) {
      for (const endSilenceMs of END_SILENCE_GRID_MS) {
        const policy = {
          ...DEFAULT_TURN_POLICY_CONFIG,
          endSilenceMs,
          completeSilenceMs: endSilenceMs,
          incompleteSilenceMs: endSilenceMs,
        };
        const withPolicy = scoreEndOfTurnWithPolicy(clip.truth, clip.probabilities, policy, null);
        const withSegmenter = scoreEndOfTurn(
          clip.truth,
          clip.probabilities,
          serverConfigFor(endSilenceMs, DEFAULT_SEGMENTER_CONFIG.offsetThreshold),
        );
        if (JSON.stringify(withPolicy) !== JSON.stringify(withSegmenter)) {
          different.push(`${clip.id} at ${endSilenceMs}`);
        }
      }
    }
    expect(different).toEqual([]);
  });

  it("row 0 of the policy sweep is equal to the default row of the segmenter sweep", () => {
    const row0 = sweepTurnPolicy(clips)[0];
    const defaultRow = sweepEndOfTurn(clips).find((row) => row.isDefault);
    const fields = [
      "pausesCut",
      "pauses",
      "turnsCut",
      "turns",
      "inLabelCutoffs",
      "waitMedianMs",
      "waitP90Ms",
      "waitN",
      "missedEnds",
    ] as const;

    expect(row0?.detector).toBe("none");
    expect(defaultRow).toBeDefined();
    for (const field of fields) {
      expect(row0?.[field], field).toBe(defaultRow?.[field]);
    }
  });

  it("the row (256, 2048) cuts no pause and no turn, misses no end, and has a shorter wait median than row 0", () => {
    const rows = sweepTurnPolicy(clips);
    const row0 = rows[0];
    const row = rows.find((r) => r.detector === "text_rule" && r.completeSilenceMs === 256 && r.incompleteSilenceMs === 2048);

    expect(row).toMatchObject({ pausesCut: 0, turnsCut: 0, missedEnds: 0 });
    expect(row?.waitMedianMs).not.toBeNull();
    expect(row0?.waitMedianMs).not.toBeNull();
    expect(row?.waitMedianMs ?? Number.POSITIVE_INFINITY).toBeLessThan(row0?.waitMedianMs ?? Number.NEGATIVE_INFINITY);
  });

  it("gives 7 text-rule points: the labeled pause of mid-pause is a dangling word, and the 4 turn ends of speech-normal are complete", () => {
    const points = textRulePoints(clips);
    const pauses = points.filter((point) => point.kind === "pause");
    const speechNormal = points.filter((point) => point.clipId === "speech-normal");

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
    expect(speechNormal).toHaveLength(4);
    expect(speechNormal.map((point) => point.rule)).toEqual([
      "terminal_punctuation",
      "terminal_punctuation",
      "terminal_punctuation",
      "terminal_punctuation",
    ]);
  });
});
