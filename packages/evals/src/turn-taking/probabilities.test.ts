import { encodeFloat32Wav, encodePcm16Wav } from "@amadeus/audio";
import type { VadAdapter, VadSession } from "@amadeus/server/src/adapters/types.js";
import { describe, expect, it } from "vitest";
import { computeWindowProbabilities, WavFormatError } from "./probabilities.js";

interface FakeVad extends VadAdapter {
  readonly windows: Float32Array[];
  opened: number;
  closed: number;
  maxInFlight: number;
}

/** A fake VAD: each window gives its first sample, or throws at window `failAt`. */
function fakeVad(failAt = -1): FakeVad {
  let inFlight = 0;
  const vad: FakeVad = {
    name: "fake",
    windows: [],
    opened: 0,
    closed: 0,
    maxInFlight: 0,
    open: async (): Promise<VadSession> => {
      vad.opened += 1;
      return {
        probability: async (window512: Float32Array): Promise<number> => {
          inFlight += 1;
          vad.maxInFlight = Math.max(vad.maxInFlight, inFlight);
          await Promise.resolve();
          inFlight -= 1;
          if (vad.windows.length === failAt) {
            throw new Error("inference failed");
          }
          vad.windows.push(window512);
          return window512[0] ?? 0;
        },
        reset: () => {},
        close: async () => {
          vad.closed += 1;
        },
      };
    },
  };
  return vad;
}

function pcm16Wav(sampleCount: number, sampleRate = 16_000, channels = 1): Uint8Array {
  const samples = new Int16Array(sampleCount);
  samples.fill(16_384);
  return encodePcm16Wav(samples, sampleRate, channels);
}

describe("computeWindowProbabilities", () => {
  it("gives 1 window for 1000 samples (3 whole mic frames)", async () => {
    const vad = fakeVad();

    const result = await computeWindowProbabilities(pcm16Wav(1000), vad);

    expect(result.probabilities).toHaveLength(1);
    expect(result.durationMs).toBe(62.5);
  });

  it("gives 31 windows for 16000 samples", async () => {
    const vad = fakeVad();

    const result = await computeWindowProbabilities(pcm16Wav(16_000), vad);

    expect(result.probabilities).toHaveLength(31);
    expect(result.durationMs).toBe(1000);
    expect(vad.windows.every((window) => window.length === 512)).toBe(true);
  });

  it("converts each sample with int16 / 32768, from sample 0", async () => {
    // 1280 samples are 4 whole mic frames, thus 2 windows.
    const samples = new Int16Array(1280);
    samples[0] = 16_384;
    samples[1] = -32_768;
    samples[511] = 32_767;
    samples[512] = -16_384;
    const vad = fakeVad();

    const result = await computeWindowProbabilities(encodePcm16Wav(samples, 16_000), vad);

    expect(result.probabilities).toEqual([0.5, -0.5]);
    expect(vad.windows[0]?.[1]).toBe(-1);
    expect(vad.windows[0]?.[511]).toBe(32_767 / 32_768);
  });

  it("opens one session, awaits each window before the next, and closes the session", async () => {
    const vad = fakeVad();

    await computeWindowProbabilities(pcm16Wav(16_000), vad);

    expect(vad.opened).toBe(1);
    expect(vad.closed).toBe(1);
    expect(vad.maxInFlight).toBe(1);
  });

  it("closes the session after an error of the VAD", async () => {
    const vad = fakeVad(2);

    await expect(computeWindowProbabilities(pcm16Wav(16_000), vad)).rejects.toThrow("inference failed");
    expect(vad.closed).toBe(1);
  });

  it.each<[string, Uint8Array]>([
    ["a 48 kHz WAV", pcm16Wav(4800, 48_000)],
    ["a stereo WAV", pcm16Wav(3200, 16_000, 2)],
    ["a float32 WAV", encodeFloat32Wav(new Float32Array(1600), 16_000)],
    ["bytes that are not a WAV file", new Uint8Array(64)],
  ])("throws a WavFormatError for %s, and opens no session", async (_name, bytes) => {
    const vad = fakeVad();

    await expect(computeWindowProbabilities(bytes, vad)).rejects.toBeInstanceOf(WavFormatError);
    expect(vad.opened).toBe(0);
  });
});
