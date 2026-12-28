// Tests with the real Smart Turn v3.2 model file, the real host and the real worker thread.
// CI has no model file, so these tests skip there. The title of the skipped block names the path
// and the download command. Download the file with `pnpm -C apps/server model:smart-turn`.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseWav } from "@amadeus/audio";
import { afterAll, describe, expect, it } from "vitest";
import { loadSmartTurnModelPath } from "../factory.js";
import { SmartTurnWorkerHost, verifySmartTurnModelFile } from "./smart-turn-host.js";
import { SMART_TURN_DOWNLOAD_COMMAND, SMART_TURN_REPO_ROOT } from "./smart-turn-files.js";
import { SmartTurnTurnDetectorAdapter, SmartTurnTurnDetectorSession } from "./smart-turn.js";

const MODEL_PATH = loadSmartTurnModelPath();
const MODEL_ABSENT = !existsSync(MODEL_PATH);

/** The spike score of speech-normal turn end 1 at the window pre100-tail0 (spikes/smart-turn/README.md, section "Scores"). */
const SPIKE_SCORE = 0.973;
const TOLERANCE = 0.01;
/** The window pre100-tail0 of speech-normal turn end 1: the label 1619 ms to 3950 ms, with 100 ms of pre-roll (1519 ms). */
const WINDOW_START = 24304;
const WINDOW_END = 63200;

function speechNormal(): Int16Array {
  const wav = parseWav(new Uint8Array(readFileSync(path.join(SMART_TURN_REPO_ROOT, "fixtures", "audio", "speech-normal.wav"))));
  expect(wav.format).toBe("pcm16");
  expect(wav.sampleRate).toBe(16000);
  expect(wav.channels).toBe(1);
  return wav.samples as Int16Array;
}

/** PCM16LE bytes of 1 frame of 320 samples. */
function frameBytes(samples: Int16Array, first: number): Uint8Array {
  const bytes = new Uint8Array(640);
  const view = new DataView(bytes.buffer);
  for (let j = 0; j < 320; j += 1) view.setInt16(2 * j, samples[first + j] ?? 0, true);
  return bytes;
}

describe.skipIf(MODEL_ABSENT)(
  `Smart Turn with the real model file ${MODEL_PATH} (with no file these tests skip; download it with "${SMART_TURN_DOWNLOAD_COMMAND}")`,
  () => {
    const host = new SmartTurnWorkerHost({ modelPath: MODEL_PATH });

    afterAll(async () => {
      await host.close();
      expect(host.stats.workerAlive).toBe(false);
    });

    it("the model file has the pinned size and SHA-256", async () => {
      await expect(verifySmartTurnModelFile(MODEL_PATH)).resolves.toBeUndefined();
    });

    it(
      "scores samples [24304, 63200) of speech-normal.wav (turn end 1, window pre100-tail0) within 0.01 of the spike score 0.9730",
      async () => {
        await host.ready();
        const samples = speechNormal().slice(WINDOW_START, WINDOW_END);
        expect(samples).toHaveLength(38896);
        const result = await host.score({}, samples, new AbortController().signal);
        expect(Math.abs(result.probability - SPIKE_SCORE)).toBeLessThanOrEqual(TOLERANCE);
        expect(result.preparationMs).toBeGreaterThan(0);
        expect(result.inferenceMs).toBeGreaterThan(0);
        expect(host.stats).toMatchObject({ verifications: 1, workerStarts: 1, workerAlive: true, running: false });
      },
      60_000,
    );

    it(
      "the adapter session scores the same window as 640 B frames: a score from 0 to 1 that says the turn is complete",
      async () => {
        const session = await new SmartTurnTurnDetectorAdapter({ host }).open();
        expect(session).toBeInstanceOf(SmartTurnTurnDetectorSession);
        const all = speechNormal();
        session.startTurn(1);
        // Whole 20 ms frames: the window bounds round to 24320 and 63360.
        for (let first = 24320; first < 63360; first += 320) session.push?.(frameBytes(all, first));
        expect((session as SmartTurnTurnDetectorSession).sampleCount).toBe(63360 - 24320);
        const score = await session.score({ turnId: 1, transcript: "", silenceMs: 0 }, new AbortController().signal);
        expect(score).not.toBeNull();
        expect(score as number).toBeGreaterThan(0.5);
        expect(score as number).toBeLessThanOrEqual(1);
        await session.close();
        expect(host.stats.workerStarts).toBe(1);
      },
      60_000,
    );
  },
);
