import { Buffer } from "node:buffer";
import { MIC_FRAME_BYTES } from "@amadeus/protocol";
import { describe, expect, it } from "vitest";
import { EchoUpsampler16kTo24k, OUTPUT_FRAME_BYTES } from "./upsampler.js";

function makeConstFrame(sampleValue: number): Uint8Array {
  const buf = new Uint8Array(MIC_FRAME_BYTES);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < MIC_FRAME_BYTES / 2; i += 1) {
    view.setInt16(i * 2, sampleValue, true);
  }
  return buf;
}

function readInt16Samples(buf: Uint8Array): number[] {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out: number[] = [];
  for (let i = 0; i < buf.byteLength / 2; i += 1) {
    out.push(view.getInt16(i * 2, true));
  }
  return out;
}

describe("EchoUpsampler16kTo24k", () => {
  it("upsamples a 640 B 16 kHz frame to a 960 B 24 kHz frame", () => {
    const upsampler = new EchoUpsampler16kTo24k();
    const out = upsampler.upsample(makeConstFrame(0));
    expect(out.byteLength).toBe(OUTPUT_FRAME_BYTES);
    expect(readInt16Samples(out)).toHaveLength(480);
  });

  it("preserves DC values across multiple frames", () => {
    for (const dc of [12345, -16384, 32767, -32768]) {
      const upsampler = new EchoUpsampler16kTo24k();
      const f1 = readInt16Samples(upsampler.upsample(makeConstFrame(dc)));
      const f2 = readInt16Samples(upsampler.upsample(makeConstFrame(dc)));
      expect(f1.every((s) => s === dc)).toBe(true);
      expect(f2.every((s) => s === dc)).toBe(true);
    }
  });

  it("maintains linear interpolation continuity across frame boundaries", () => {
    const upsampler = new EchoUpsampler16kTo24k();

    const frame1 = new Uint8Array(MIC_FRAME_BYTES);
    const frame2 = new Uint8Array(MIC_FRAME_BYTES);
    const v1 = new DataView(frame1.buffer);
    const v2 = new DataView(frame2.buffer);

    for (let i = 0; i < 320; i += 1) {
      v1.setInt16(i * 2, i * 10 - 3200, true);
      v2.setInt16(i * 2, (i + 320) * 10 - 3200, true);
    }

    const out1 = readInt16Samples(upsampler.upsample(frame1));
    const out2 = readInt16Samples(upsampler.upsample(frame2));

    // Sample 319 is -10; sample 320 is 0; sample 321 is +10.
    // Boundary steps must stay smooth (+7, +6, +7) instead of jumping or clamping.
    expect(out1[479]).toBe(-10);
    expect(out2[0]).toBe(-3);
    expect(out2[1]).toBe(3);
    expect(out2[2]).toBe(10);
  });

  it("handles an input frame at an odd byteOffset inside a larger Node Buffer", () => {
    const upsamplerAligned = new EchoUpsampler16kTo24k();
    const upsamplerOdd = new EchoUpsampler16kTo24k();

    const aligned = new Uint8Array(MIC_FRAME_BYTES);
    const view = new DataView(aligned.buffer);
    for (let i = 0; i < 320; i += 1) {
      view.setInt16(i * 2, Math.round(12000 * Math.sin(i * 0.1)), true);
    }

    const slab = Buffer.alloc(MIC_FRAME_BYTES + 5, 0xaa);
    const oddSlice = slab.subarray(1, 1 + MIC_FRAME_BYTES);
    expect(oddSlice.byteOffset % 2).toBe(1);
    oddSlice.set(aligned, 0);

    const outAligned = upsamplerAligned.upsample(aligned);
    const outOdd = upsamplerOdd.upsample(oddSlice);
    expect(Array.from(outOdd)).toEqual(Array.from(outAligned));
  });

  it("rejects frames whose byteLength is not 640 and supports reset()", () => {
    const upsampler = new EchoUpsampler16kTo24k();
    expect(() => upsampler.upsample(new Uint8Array(639))).toThrow(RangeError);
    expect(() => upsampler.upsample(new Uint8Array(642))).toThrow(RangeError);

    upsampler.upsample(makeConstFrame(5000));
    upsampler.reset();
    const afterReset = readInt16Samples(upsampler.upsample(makeConstFrame(-100)));
    expect(afterReset.every((s) => s === -100)).toBe(true);
  });
});
