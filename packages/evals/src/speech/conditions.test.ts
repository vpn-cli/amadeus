import { float32ToInt16, generateWhiteNoise, int16ToFloat32, measureSnrDb } from "@amadeus/audio";
import { describe, expect, it } from "vitest";
import { listSpeechConditions, renderSpeechClip, type SpeechCondition } from "./conditions.js";

const OPTIONS = { sampleRate: 16000, padMs: 250 } as const;
const PAD = 4000;

function sine(length: number, amplitude: number): Float32Array {
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    out[i] = amplitude * Math.sin((2 * Math.PI * 440 * i) / 16000);
  }
  return out;
}

const NOISE_SET = {
  snrDb: [20, 10, 5],
  noise: [
    { id: "white", kind: "white" as const, seed: 1 },
    { id: "room", kind: "clip" as const, wav: "fixtures/room.wav", segment: { startMs: 0, endMs: 5000 } },
  ],
};

const WHITE_10: SpeechCondition = { id: "white-10db", noiseId: "white", snrDb: 10 };

describe("listSpeechConditions", () => {
  it("gives clean first, then each noise at each SNR in file sequence", () => {
    expect(listSpeechConditions(NOISE_SET).map((condition) => condition.id)).toEqual([
      "clean",
      "white-20db",
      "white-10db",
      "white-5db",
      "room-20db",
      "room-10db",
      "room-5db",
    ]);
  });

  it("keeps the noise id and the SNR of each condition", () => {
    const [clean, first] = listSpeechConditions(NOISE_SET);
    expect(clean).toEqual({ id: "clean", noiseId: null, snrDb: null });
    expect(first).toEqual({ id: "white-20db", noiseId: "white", snrDb: 20 });
  });

  it("gives only clean for a set with no noise", () => {
    expect(listSpeechConditions({ snrDb: [10], noise: [] })).toEqual([{ id: "clean", noiseId: null, snrDb: null }]);
  });
});

describe("renderSpeechClip", () => {
  const speech = sine(16000, 0.1);
  const noise = generateWhiteNoise(160000, 20261222);

  it("adds silent pads around the clean speech", () => {
    const rendered = renderSpeechClip(speech, { id: "clean", noiseId: null, snrDb: null }, null, OPTIONS);
    expect(rendered.length).toBe(speech.length + 2 * PAD);
    expect(rendered.subarray(0, PAD).every((sample) => sample === 0)).toBe(true);
    expect(rendered.subarray(PAD + speech.length).every((sample) => sample === 0)).toBe(true);
    expect(Array.from(rendered.subarray(PAD, PAD + speech.length))).toEqual(Array.from(float32ToInt16(speech)));
  });

  it("mixes the noise at the SNR of the condition, with the speech power of the clip", () => {
    const rendered = int16ToFloat32(renderSpeechClip(speech, WHITE_10, noise, OPTIONS));
    expect(rendered.length).toBe(speech.length + 2 * PAD);
    const residual = new Float32Array(rendered.length);
    for (let i = 0; i < rendered.length; i++) {
      const clean = i >= PAD && i < PAD + speech.length ? (speech[i - PAD] ?? 0) : 0;
      residual[i] = (rendered[i] ?? 0) - clean;
    }
    expect(Math.abs(measureSnrDb(speech, residual) - 10)).toBeLessThanOrEqual(0.05);
  });

  it("gives equal arrays for equal inputs", () => {
    const first = renderSpeechClip(speech, WHITE_10, noise, OPTIONS);
    const second = renderSpeechClip(speech, WHITE_10, noise, OPTIONS);
    expect(second.length).toBe(first.length);
    expect(second.every((sample, index) => sample === first[index])).toBe(true);
  });

  it("throws for a noise condition with no noise samples", () => {
    expect(() => renderSpeechClip(speech, WHITE_10, null, OPTIONS)).toThrow(/white-10db/);
  });
});
