import { describe, expect, it } from "vitest";
import {
  WAV_HEADER_BYTES,
  encodePcm16Wav,
  encodePcm16WavHeader,
  parseWav,
} from "./wav.js";

function ramp(length: number, start: number): Int16Array {
  const samples = new Int16Array(length);
  for (let i = 0; i < length; i += 1) {
    samples[i] = ((start + i * 37) % 65536) - 32768;
  }
  return samples;
}

function readU32(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
    offset,
    true,
  );
}

function int16ToLeBytes(samples: Int16Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    view.setInt16(i * 2, samples[i] ?? 0, true);
  }
  return bytes;
}

describe("encodePcm16WavHeader", () => {
  it("encodePcm16WavHeader gives the first 44 bytes of encodePcm16Wav", () => {
    expect(WAV_HEADER_BYTES).toBe(44);
    for (const length of [0, 1, 320, 1001]) {
      for (const rate of [16000, 24000, 48000]) {
        const samples = ramp(length, length + rate);
        const header = encodePcm16WavHeader(length * 2, rate);
        expect(header).toBeInstanceOf(Uint8Array);
        expect(header.byteLength).toBe(44);
        expect(header).toEqual(encodePcm16Wav(samples, rate).subarray(0, 44));
        expect(encodePcm16WavHeader(length * 2, rate, 1)).toEqual(header);
        expect(readU32(header, 4)).toBe(36 + length * 2);
        expect(readU32(header, 40)).toBe(length * 2);
      }
    }
    const stereo = ramp(640, 3);
    expect(encodePcm16WavHeader(640 * 2, 24000, 2)).toEqual(
      encodePcm16Wav(stereo, 24000, 2).subarray(0, 44),
    );

    // The largest length that the RIFF size field can hold.
    const max = encodePcm16WavHeader(4294967259, 16000);
    expect(readU32(max, 4)).toBe(4294967295);
    expect(readU32(max, 40)).toBe(4294967259);

    // Each call gives a new buffer.
    const a = encodePcm16WavHeader(10, 16000);
    const b = encodePcm16WavHeader(10, 16000);
    expect(a).not.toBe(b);
    expect(a.buffer).not.toBe(b.buffer);
  });

  it("a header and PCM bytes parse to the same samples", () => {
    for (const [length, rate] of [
      [0, 16000],
      [320, 16000],
      [480, 24000],
      [7, 24000],
    ] as const) {
      const samples = ramp(length, 11);
      const pcm = int16ToLeBytes(samples);
      const file = new Uint8Array(44 + pcm.byteLength);
      file.set(encodePcm16WavHeader(pcm.byteLength, rate), 0);
      file.set(pcm, 44);

      expect(file).toEqual(encodePcm16Wav(samples, rate));
      const parsed = parseWav(file);
      expect(parsed.format).toBe("pcm16");
      expect(parsed.audioFormat).toBe(1);
      expect(parsed.bitsPerSample).toBe(16);
      expect(parsed.sampleRate).toBe(rate);
      expect(parsed.channels).toBe(1);
      expect(parsed.sampleCount).toBe(length);
      expect(Array.from(parsed.samples)).toEqual(Array.from(samples));
    }
  });

  it("encodePcm16WavHeader rejects bad input", () => {
    for (const bad of [-1, 1.5, 4294967260, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => encodePcm16WavHeader(bad, 16000)).toThrow(Error);
    }
    for (const bad of [0, -16000, 1.5, Number.NaN]) {
      expect(() => encodePcm16WavHeader(0, bad)).toThrow(Error);
    }
    for (const bad of [0, -1, 1.5]) {
      expect(() => encodePcm16WavHeader(0, 16000, bad)).toThrow(Error);
    }
    expect(() => encodePcm16WavHeader(0, 16000)).not.toThrow();
  });
});
