import { readFile } from "node:fs/promises";
import { SileroVadAdapter } from "@amadeus/server/src/adapters/vad/silero.js";
import { DEFAULT_SEGMENTER_CONFIG } from "@amadeus/server/src/vad/segmenter.js";
import { beforeAll, describe, expect, it } from "vitest";
import { clientBargeInTriggers, DEFAULT_CLIENT_BARGE_IN_CONFIG } from "./barge-in-rule.js";
import { loadTurnTakingSet } from "./manifest.js";
import { computeWindowProbabilities } from "./probabilities.js";
import { scoreBargeIn, scoreEndOfTurn, serverFalseOnsets } from "./score.js";
import { serverConfigFor, type ClipInput } from "./sweep.js";

// Real Silero v6.3 (onnxruntime-node, through the server adapter) on the 5 committed fixture clips.
// The expected values at the default config are the facts of test I2 in apps/server/src/adapters/vad/silero.test.ts.

const clips = new Map<string, ClipInput>();

function clipNamed(id: string): ClipInput {
  const clip = clips.get(id);
  if (clip === undefined) {
    throw new Error(`clip ${id} is not loaded`);
  }
  return clip;
}

beforeAll(async () => {
  const vad = new SileroVadAdapter();
  for (const entry of await loadTurnTakingSet()) {
    const { probabilities, durationMs } = await computeWindowProbabilities(new Uint8Array(await readFile(entry.wavPath)), vad);
    clips.set(entry.id, { id: entry.id, background: entry.background, durationMs, truth: entry.truth, probabilities });
  }
}, 30_000);

describe("turn-taking set with the real Silero model, at the default config", () => {
  it("gives one probability for each whole window of each clip", () => {
    for (const clip of clips.values()) {
      expect(clip.probabilities).toHaveLength(Math.floor(Math.floor((clip.durationMs * 16) / 320) * 320 / 512));
    }
  });

  it("speech-normal: 4 turns, no false cutoff, and 4 waits from 450 to 1050 ms", () => {
    const clip = clipNamed("speech-normal");
    const score = scoreEndOfTurn(clip.truth, clip.probabilities, DEFAULT_SEGMENTER_CONFIG);

    expect(score.turns).toHaveLength(4);
    expect(score.turns.flatMap((turn) => turn.falseCutoffsMs)).toEqual([]);
    expect(score.inLabelCutoffs).toBe(0);
    for (const turn of score.turns) {
      expect(turn.waitMs).not.toBeNull();
      expect(turn.waitMs).toBeGreaterThanOrEqual(450);
      expect(turn.waitMs).toBeLessThanOrEqual(1050);
    }
  });

  it("mid-pause: turn 1 is not cut, and the pause of labels 2 to 3 is cut at 550 and not cut at 2048", () => {
    const clip = clipNamed("mid-pause");
    const atDefault = scoreEndOfTurn(clip.truth, clip.probabilities, DEFAULT_SEGMENTER_CONFIG);
    const at2048 = scoreEndOfTurn(clip.truth, clip.probabilities, serverConfigFor(2048, DEFAULT_SEGMENTER_CONFIG.offsetThreshold));

    expect(atDefault.turns[0]?.falseCutoffsMs).toEqual([]);
    expect(atDefault.pauses).toHaveLength(1);
    expect(atDefault.pauses[0]).toMatchObject({ beforeLabel: 2, afterLabel: 3, lengthMs: 1372, cut: true });
    expect(at2048.pauses[0]).toMatchObject({ beforeLabel: 2, afterLabel: 3, cut: false });
  });

  it("gives the server false onsets of test I2: cough 0, noise-only 1, echo-speakers 1", () => {
    const onsets = Object.fromEntries(
      ["cough", "noise-only", "echo-speakers", "speech-normal", "mid-pause"].map((id) => {
        const clip = clipNamed(id);
        return [id, serverFalseOnsets(clip.truth, clip.probabilities, DEFAULT_SEGMENTER_CONFIG).length];
      }),
    );

    expect(onsets).toEqual({ cough: 0, "noise-only": 1, "echo-speakers": 1, "speech-normal": 0, "mid-pause": 0 });
  });

  it("the client default rule hits 4 of 4 turns of speech-normal", () => {
    const clip = clipNamed("speech-normal");
    const triggers = clientBargeInTriggers(clip.probabilities, DEFAULT_CLIENT_BARGE_IN_CONFIG);
    const score = scoreBargeIn(clip.truth, triggers, clip.durationMs);

    expect(score.onsetDelaysMs).toHaveLength(4);
    expect(score.onsetDelaysMs.every((delay) => delay !== null)).toBe(true);
  });
});
