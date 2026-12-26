import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseWav } from "@amadeus/audio";
import { MIC_FRAME_BYTES } from "@amadeus/protocol";
import { describe, expect, it } from "vitest";
import {
  NO_TURN_SCORE,
  PolicyVadSegmenter,
  type TurnScoreSource,
} from "../../vad/policy-segmenter.js";
import {
  DEFAULT_TURN_POLICY_CONFIG,
  type TurnPolicyConfig,
} from "../../vad/turn-policy.js";
import type { VadSegmentEvent, VadSegmenter } from "../types.js";
import { SileroVadAdapter, SileroVadSegmenter } from "./silero.js";

// Locked test of the verifier (run 20261226-1012-turnrt, subtask S2).
// The real Silero model and fixture WAV files: PolicyVadSegmenter against SileroVadSegmenter.
// The tests hold no frame number of one machine: they compare with the SileroVadSegmenter run of the same test.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../../../..");
const FIXTURES_DIR = path.join(REPO_ROOT, "fixtures/audio");
const TIMEOUT_MS = 60_000;

/** Policy P3: a complete score waits 256 ms, an incomplete score waits 1504 ms. */
const POLICY_P3: TurnPolicyConfig = {
  endSilenceMs: 550,
  completeThreshold: 0.7,
  completeSilenceMs: 256,
  incompleteThreshold: 0.3,
  incompleteSilenceMs: 1504,
};

/** A turn detector score source that always gives the same score. */
function fixedTurnDetectorScore(score: number | null): TurnScoreSource {
  return {
    currentScore: () => score,
    onSilentWindow: () => {},
    onVoicedWindow: () => {},
    onSpeechEnd: () => {},
  };
}

async function loadFrames(fileName: string, zeroFramesAfter = 0): Promise<Uint8Array[]> {
  const wav = parseWav(new Uint8Array(await readFile(path.join(FIXTURES_DIR, fileName))));
  expect(wav.sampleRate).toBe(16_000);
  const pcm = new Uint8Array(wav.samples.length * 2);
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  for (let i = 0; i < wav.samples.length; i += 1) {
    view.setInt16(i * 2, wav.samples[i] ?? 0, true);
  }
  const frames: Uint8Array[] = [];
  const total = Math.floor(pcm.byteLength / MIC_FRAME_BYTES);
  for (let seq = 0; seq < total; seq += 1) {
    frames.push(pcm.slice(seq * MIC_FRAME_BYTES, (seq + 1) * MIC_FRAME_BYTES));
  }
  for (let i = 0; i < zeroFramesAfter; i += 1) {
    frames.push(new Uint8Array(MIC_FRAME_BYTES));
  }
  return frames;
}

async function feedAll(segmenter: VadSegmenter, frames: readonly Uint8Array[]): Promise<VadSegmentEvent[]> {
  const events: VadSegmentEvent[] = [];
  try {
    for (let seq = 0; seq < frames.length; seq += 1) {
      events.push(...(await segmenter.feedFrame(frames[seq]!, seq)));
    }
  } finally {
    await segmenter.close();
  }
  return events;
}

async function runBase(frames: readonly Uint8Array[]): Promise<VadSegmentEvent[]> {
  const session = await new SileroVadAdapter().open();
  return feedAll(new SileroVadSegmenter(session), frames);
}

async function runPolicy(
  frames: readonly Uint8Array[],
  policy: TurnPolicyConfig,
  scoreSource: TurnScoreSource,
): Promise<VadSegmentEvent[]> {
  const vadSession = await new SileroVadAdapter().open();
  return feedAll(new PolicyVadSegmenter({ vadSession, policy, scoreSource }), frames);
}

type EndEvent = Extract<VadSegmentEvent, { type: "speech_end" }>;
type ConfirmEvent = Extract<VadSegmentEvent, { type: "speech_confirm" }>;

function endsOf(events: readonly VadSegmentEvent[]): EndEvent[] {
  return events.filter((e): e is EndEvent => e.type === "speech_end");
}

function confirmsOf(events: readonly VadSegmentEvent[]): ConfirmEvent[] {
  return events.filter((e): e is ConfirmEvent => e.type === "speech_confirm");
}

describe("PolicyVadSegmenter with the real Silero model", () => {
  it(
    "real Silero, speech-normal.wav: the default policy gives the events of SileroVadSegmenter",
    async () => {
      const frames = await loadFrames("speech-normal.wav");
      const base = await runBase(frames);
      expect(endsOf(base).length).toBeGreaterThanOrEqual(1);

      const noScore = await runPolicy(frames, DEFAULT_TURN_POLICY_CONFIG, NO_TURN_SCORE);
      expect(noScore).toEqual(base);

      const scoreOne = await runPolicy(frames, DEFAULT_TURN_POLICY_CONFIG, fixedTurnDetectorScore(1));
      expect(scoreOne).toEqual(base);
    },
    TIMEOUT_MS,
  );

  it(
    "real Silero, speech-normal.wav: a complete score ends each segment at 256 ms of silence",
    async () => {
      const frames = await loadFrames("speech-normal.wav");
      const baseEnds = endsOf(await runBase(frames));
      expect(baseEnds.length).toBeGreaterThanOrEqual(1);

      const ends = endsOf(await runPolicy(frames, POLICY_P3, fixedTurnDetectorScore(1)));
      expect(ends).toHaveLength(baseEnds.length);
      ends.forEach((end, i) => {
        const baseEnd = baseEnds[i]!;
        expect(end.vadEndMs).toBe(256);
        expect(end.t0Seq).toBe(baseEnd.t0Seq);
        expect(end.seq).toBeLessThan(baseEnd.seq);
      });
    },
    TIMEOUT_MS,
  );

  it(
    "real Silero, mid-pause.wav: an incomplete score keeps the turn over the pause of 992 ms",
    async () => {
      const frames = await loadFrames("mid-pause.wav", 100);
      const base = await runBase(frames);
      const baseEnds = endsOf(base);
      expect(baseEnds).toHaveLength(3);
      for (const end of baseEnds) {
        expect(end.vadEndMs).toBe(576);
      }

      const events = await runPolicy(frames, POLICY_P3, fixedTurnDetectorScore(0));
      expect(confirmsOf(events)).toHaveLength(2);
      const ends = endsOf(events);
      expect(ends).toHaveLength(2);
      for (const end of ends) {
        expect(end.vadEndMs).toBe(1504);
      }
      expect(ends.map((e) => e.t0Seq)).toEqual([baseEnds[0]!.t0Seq, baseEnds[2]!.t0Seq]);
    },
    TIMEOUT_MS,
  );
});
