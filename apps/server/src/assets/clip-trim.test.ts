import { describe, expect, it } from "vitest";
import {
  CLIP_SAMPLE_RATE,
  measureClipSilence,
  trimClipSilence,
} from "./clip-trim.js";

function makePcm(samples: readonly number[]): Uint8Array {
  const buf = new Uint8Array(samples.length * 2);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    view.setInt16(i * 2, samples[i]!, true);
  }
  return buf;
}

function readSamples(pcm: Uint8Array): number[] {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const out: number[] = [];
  for (let i = 0; i < pcm.byteLength / 2; i += 1) {
    out.push(view.getInt16(i * 2, true));
  }
  return out;
}

describe("trimClipSilence and measureClipSilence", () => {
  it("measures leading and trailing silence below -50 dBFS in ms", () => {
    const samplesPerMs = CLIP_SAMPLE_RATE / 1000;
    const samples = [
      ...Array(40 * samplesPerMs).fill(50), // -56 dBFS (< -50 dBFS)
      ...Array(20 * samplesPerMs).fill(4000), // speech
      ...Array(80 * samplesPerMs).fill(-30), // < -50 dBFS
    ];
    const measurement = measureClipSilence(makePcm(samples));
    expect(measurement.leadingSilenceMs).toBe(40);
    expect(measurement.trailingSilenceMs).toBe(80);
    expect(measurement.durationMs).toBe(140);
  });

  it("caps leading silence at 20 ms, trailing silence at 50 ms, applies 5 ms fades, and keeps byte count even", () => {
    const samplesPerMs = CLIP_SAMPLE_RATE / 1000;
    const leadSilent = 100 * samplesPerMs;
    const active = 30 * samplesPerMs;
    const trailSilent = 120 * samplesPerMs;
    const input = makePcm([
      ...Array(leadSilent).fill(40),
      ...Array(active).fill(10_000),
      ...Array(trailSilent).fill(40),
    ]);

    // Append an odd byte to confirm even output enforcement.
    const oddInput = new Uint8Array(input.byteLength + 1);
    oddInput.set(input, 0);
    oddInput[oddInput.byteLength - 1] = 0x7f;

    const trimmed = trimClipSilence(oddInput);
    expect(trimmed.byteLength % 2).toBe(0);
    // Expected: 20 ms lead + 30 ms active + 50 ms trail = 100 ms = 4800 bytes
    expect(trimmed.byteLength).toBe(100 * samplesPerMs * 2);

    const out = readSamples(trimmed);
    // 5 ms fade-in at start (120 samples): sample 0 is 0; sample 60 is half of 40 = 20
    expect(out[0]).toBe(0);
    expect(out[60]).toBe(20);
    // Active region unaffected
    expect(out[20 * samplesPerMs + 10]).toBe(10_000);
    // 5 ms fade-out at end: last sample is 0; 60 samples from end is half of 40 = 20
    expect(out[out.length - 1]).toBe(0);
    expect(out[out.length - 1 - 60]).toBe(20);
  });

  it("applies 5 ms fade-in and fade-out directly to speech when no silence is present", () => {
    const samplesPerMs = CLIP_SAMPLE_RATE / 1000;
    const input = makePcm(Array(30 * samplesPerMs).fill(10_000));
    const trimmed = trimClipSilence(input);
    expect(trimmed.byteLength).toBe(input.byteLength);

    const out = readSamples(trimmed);
    expect(out[0]).toBe(0);
    expect(out[60]).toBe(5000);
    expect(out[120]).toBe(10_000);
    expect(out[out.length - 121]).toBe(10_000);
    expect(out[out.length - 61]).toBe(5000);
    expect(out[out.length - 1]).toBe(0);
  });

  it("keeps shorter leading/trailing silence unchanged and returns empty for pure silence", () => {
    const samplesPerMs = CLIP_SAMPLE_RATE / 1000;
    const shortInput = makePcm([
      ...Array(5 * samplesPerMs).fill(0),
      ...Array(15 * samplesPerMs).fill(8000),
      ...Array(10 * samplesPerMs).fill(0),
    ]);
    expect(trimClipSilence(shortInput).byteLength).toBe(shortInput.byteLength);
    expect(trimClipSilence(makePcm(Array(240).fill(10)))).toEqual(new Uint8Array(0));
  });
});
