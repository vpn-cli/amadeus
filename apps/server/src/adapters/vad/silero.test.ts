import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseWav } from "@amadeus/audio";
import { MIC_FRAME_BYTES } from "@amadeus/protocol";
import * as ort from "onnxruntime-node";
import { describe, expect, it } from "vitest";
import { parseAudacityLabels } from "../fakes/fake-vad.js";
import { AdapterError, type VadSegmentEvent } from "../types.js";
import {
  SileroVadAdapter,
  SileroVadSegmenterAdapter,
  type SileroInferenceRunner,
} from "./silero.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../../../..");
const FIXTURES_DIR = path.join(REPO_ROOT, "fixtures/audio");

function makePcmFrame(fillValue = 0): Uint8Array {
  const buf = new Uint8Array(MIC_FRAME_BYTES);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < 320; i += 1) {
    view.setInt16(i * 2, fillValue, true);
  }
  return buf;
}

describe("SileroVadAdapter and SileroVadSegmenterAdapter", () => {
  it("re-chunks 320-sample frames into 512-sample ONNX windows and preserves context/state", async () => {
    const seenInputs: number[][] = [];
    const runner: SileroInferenceRunner = {
      run: async ({ input, sr }) => {
        expect(input.dims).toEqual([1, 576]);
        expect(sr.data[0]).toBe(16000n);
        seenInputs.push(Array.from(input.data as Float32Array));
        return {
          output: new ort.Tensor("float32", Float32Array.from([0.9]), [1, 1]),
          stateN: new ort.Tensor("float32", new Float32Array(2 * 1 * 128), [
            2,
            1,
            128,
          ]),
        };
      },
    };

    const adapter = new SileroVadSegmenterAdapter({
      createRunner: async () => runner,
    });
    const vad = await adapter.open();

    // 8 x 512 = 4096 samples = 12.8 frames -> 13 frames of 320 samples (4160 samples)
    const events: VadSegmentEvent[] = [];
    for (let seq = 0; seq < 13; seq += 1) {
      const f = makePcmFrame(1000);
      events.push(...(await vad.feedFrame(f, seq)));
    }

    expect(seenInputs).toHaveLength(8);
    expect(events).toEqual([{ type: "speech_confirm", seq: 12, startSeq: 0 }]);

    vad.reset();
    await vad.close();
  });

  it("maps bad frames, model open errors, and inference errors to AdapterError(vad)", async () => {
    const failingOpen = new SileroVadAdapter({
      createRunner: async () => {
        throw new Error("missing model");
      },
    });
    await expect(failingOpen.open()).rejects.toMatchObject({
      stage: "vad",
      code: "vad_open_failed",
      retryable: false,
    });

    const failingRun = new SileroVadSegmenterAdapter({
      createRunner: async () => ({
        run: async () => {
          throw new Error("ort_boom");
        },
      }),
    });
    const vad = await failingRun.open();
    await expect(vad.feedFrame(new Uint8Array(639), 0)).rejects.toMatchObject({
      stage: "vad",
      code: "bad_frame_size",
      retryable: false,
    });
    await expect(vad.feedFrame(makePcmFrame(0), 0)).resolves.toEqual([]);
    await expect(vad.feedFrame(makePcmFrame(0), 1)).rejects.toBeInstanceOf(
      AdapterError,
    );
    await vad.close();
  });

  it("detects expected segment counts and timings across all 5 audio fixtures (I2)", async () => {
    const expectedCounts: Readonly<Record<string, number>> = {
      "speech-normal": 4,
      "mid-pause": 3,
      cough: 0,
      "noise-only": 1,
      "echo-speakers": 1,
    };

    const adapter = new SileroVadSegmenterAdapter();

    for (const [name, expectedCount] of Object.entries(expectedCounts)) {
      const wavPath = path.join(FIXTURES_DIR, `${name}.wav`);
      const wav = parseWav(new Uint8Array(await readFile(wavPath)));
      expect(wav.sampleRate).toBe(16_000);

      const pcm = new Uint8Array(wav.samples.byteLength);
      const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
      for (let i = 0; i < wav.samples.length; i += 1) {
        view.setInt16(i * 2, wav.samples[i] ?? 0, true);
      }

      const vad = await adapter.open();
      const confirms: Array<{ seq: number; startSeq: number }> = [];
      const ends: Array<{ seq: number; t0Seq: number; vadEndMs: number }> = [];
      const totalFrames = Math.floor(pcm.byteLength / MIC_FRAME_BYTES);

      for (let seq = 0; seq < totalFrames; seq += 1) {
        const frame = pcm.subarray(
          seq * MIC_FRAME_BYTES,
          (seq + 1) * MIC_FRAME_BYTES,
        );
        const events = await vad.feedFrame(frame, seq);
        for (const ev of events) {
          if (ev.type === "speech_confirm") {
            confirms.push({ seq: ev.seq, startSeq: ev.startSeq });
          } else {
            ends.push({ seq: ev.seq, t0Seq: ev.t0Seq, vadEndMs: ev.vadEndMs });
          }
        }
      }
      await vad.close();

      expect(confirms).toHaveLength(expectedCount);
      expect(ends).toHaveLength(expectedCount);

      for (let i = 0; i < ends.length; i += 1) {
        expect(ends[i]!.vadEndMs).toBe(576);
        const confirmLagMs = (confirms[i]!.seq - confirms[i]!.startSeq) * 20;
        expect(confirmLagMs).toBeGreaterThanOrEqual(240);
        expect(confirmLagMs).toBeLessThanOrEqual(280);
      }

      if (name === "speech-normal" || name === "mid-pause") {
        const labels = parseAudacityLabels(
          await readFile(path.join(FIXTURES_DIR, `${name}.labels.txt`), "utf8"),
        );
        expect(labels).toHaveLength(expectedCount);
        for (let i = 0; i < labels.length; i += 1) {
          const detectedStartMs = confirms[i]!.startSeq * 20;
          const detectedEndMs = (ends[i]!.t0Seq + 1) * 20;
          const startDelta = detectedStartMs - labels[i]!.startMs;
          const endDelta = detectedEndMs - labels[i]!.endMs;
          expect(startDelta).toBeGreaterThanOrEqual(-50);
          expect(startDelta).toBeLessThanOrEqual(80);
          expect(endDelta).toBeGreaterThanOrEqual(-100);
          expect(endDelta).toBeLessThanOrEqual(450);
        }
      }
    }
  }, 20_000);
});
