// @vitest-environment node
import { MIC_FRAME_BYTES, pcm16LeToFloat32 } from "@amadeus/protocol";
import { describe, expect, it } from "vitest";
import {
  CAPTURE_FRAME_SAMPLES,
  CaptureFramer,
  downmixToMono,
} from "./capture-framer.js";

describe("capture-framer (pure 2-channel downmix and 640 B framing)", () => {
  it("downmixes 2 channels to mono by averaging sample pairs", () => {
    const ch0 = new Float32Array([0.6, -0.4, 1.0, -1.0]);
    const ch1 = new Float32Array([0.2, 0.8, -1.0, -1.0]);

    const mono = downmixToMono([ch0, ch1]);
    expect(mono).toHaveLength(4);
    expect(mono[0]).toBeCloseTo(0.4, 6);
    expect(mono[1]).toBeCloseTo(0.2, 6);
    expect(mono[2]).toBeCloseTo(0.0, 6);
    expect(mono[3]).toBeCloseTo(-1.0, 6);
  });

  it("handles single-channel and empty inputs in downmixToMono", () => {
    expect(downmixToMono([])).toHaveLength(0);
    expect(downmixToMono([new Float32Array(0)])).toHaveLength(0);

    const ch0 = new Float32Array([0.25, -0.5]);
    expect(Array.from(downmixToMono([ch0]))).toEqual(Array.from(ch0));
  });

  it("emits exact 640 B PCM16LE frames with monotonic seq from 2-channel 48 kHz quanta", () => {
    const framer = new CaptureFramer(48000);
    const totalSamples = 48000; // 1.0 s -> 50 frames at 20 ms (after ~128-sample delay)
    const blockSize = 128;
    const ch0 = new Float32Array(totalSamples);
    const ch1 = new Float32Array(totalSamples);

    for (let i = 0; i < totalSamples; i++) {
      // 1 kHz sine in ch0 and silence in ch1 -> mono average should have amplitude 0.4
      ch0[i] = 0.8 * Math.sin((2 * Math.PI * 1000 * i) / 48000);
      ch1[i] = 0;
    }

    const emitted: Array<{ seq: number; pcm16Le: Uint8Array }> = [];
    for (let offset = 0; offset < totalSamples; offset += blockSize) {
      const end = Math.min(offset + blockSize, totalSamples);
      const frames = framer.process([
        ch0.subarray(offset, end),
        ch1.subarray(offset, end),
      ]);
      emitted.push(...frames);
    }

    expect(emitted.length).toBeGreaterThanOrEqual(48);
    for (let i = 0; i < emitted.length; i++) {
      expect(emitted[i]?.seq).toBe(i);
      expect(emitted[i]?.pcm16Le.byteLength).toBe(MIC_FRAME_BYTES);
    }

    // Check steady-state peak amplitude of decoded 16 kHz PCM16LE matches ~0.4 downmixed sine
    const steadySamples = pcm16LeToFloat32(emitted[10]!.pcm16Le);
    expect(steadySamples).toHaveLength(CAPTURE_FRAME_SAMPLES);
    let maxAbs = 0;
    for (let i = 0; i < steadySamples.length; i++) {
      maxAbs = Math.max(maxAbs, Math.abs(steadySamples[i] ?? 0));
    }
    expect(maxAbs).toBeGreaterThan(0.35);
    expect(maxAbs).toBeLessThan(0.45);
  });

  it("cancels opposite-phase 2-channel signals to silence and resets seq on reset()", () => {
    const framer = new CaptureFramer(16000);
    const ch0 = new Float32Array(320).fill(0.5);
    const ch1 = new Float32Array(320).fill(-0.5);

    const frames = framer.process([ch0, ch1]);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.seq).toBe(0);
    expect(frames[0]?.pcm16Le.byteLength).toBe(MIC_FRAME_BYTES);
    const decoded = pcm16LeToFloat32(frames[0]!.pcm16Le);
    expect(decoded.every((s) => s === 0)).toBe(true);

    framer.reset();
    const afterReset = framer.process([new Float32Array(320).fill(0.25)]);
    expect(afterReset[0]?.seq).toBe(0);
  });
});
