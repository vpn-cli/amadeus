// Locked test of subtask S2 (run 20261224-1855-smturn). The verifier wrote it before the code existed.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parsePcm16Wav, WavFormatError } from "./wav.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

interface WavShape {
  readonly sampleRate?: number;
  readonly channels?: number;
  readonly bitsPerSample?: number;
  readonly format?: number;
  /** A chunk before the data chunk, for example a LIST chunk. */
  readonly extraChunk?: boolean;
}

/** A RIFF/WAVE file with a fmt chunk and a data chunk of 16-bit samples. */
function wavBytes(samples: readonly number[], shape: WavShape = {}): Uint8Array {
  const { sampleRate = 16000, channels = 1, bitsPerSample = 16, format = 1, extraChunk = false } = shape;
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, i) => data.writeInt16LE(sample, i * 2));
  const fmt = Buffer.alloc(24);
  fmt.write("fmt ", 0, "ascii");
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(format, 8);
  fmt.writeUInt16LE(channels, 10);
  fmt.writeUInt32LE(sampleRate, 12);
  fmt.writeUInt32LE((sampleRate * channels * bitsPerSample) / 8, 16);
  fmt.writeUInt16LE((channels * bitsPerSample) / 8, 20);
  fmt.writeUInt16LE(bitsPerSample, 22);
  const list = Buffer.alloc(extraChunk ? 14 : 0);
  if (extraChunk) {
    list.write("LIST", 0, "ascii");
    list.writeUInt32LE(6, 4);
    list.write("INFOab", 8, "ascii");
  }
  const dataHeader = Buffer.alloc(8);
  dataHeader.write("data", 0, "ascii");
  dataHeader.writeUInt32LE(data.length, 4);
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(4 + fmt.length + list.length + dataHeader.length + data.length, 4);
  header.write("WAVE", 8, "ascii");
  return new Uint8Array(Buffer.concat([header, fmt, list, dataHeader, data]));
}

const SAMPLES = [0, 1000, -1000, 32767, -32768, 7];

describe("parsePcm16Wav", () => {
  it("reads a 16 kHz mono pcm16 WAV", () => {
    for (const extraChunk of [false, true]) {
      const wav = parsePcm16Wav(wavBytes(SAMPLES, { extraChunk }));

      expect(wav.sampleRate).toBe(16000);
      expect(wav.samples).toBeInstanceOf(Int16Array);
      expect([...wav.samples]).toEqual(SAMPLES);
    }

    // A fixture of the repo: 16 kHz mono pcm16, 385920 data bytes.
    const fixture = parsePcm16Wav(new Uint8Array(readFileSync(path.join(REPO_ROOT, "fixtures/audio/mid-pause.wav"))));
    expect(fixture.sampleRate).toBe(16000);
    expect(fixture.samples).toHaveLength(192_960);
  });

  it("rejects a WAV that is not 16 kHz mono pcm16", () => {
    const wrong: readonly Uint8Array[] = [
      wavBytes(SAMPLES, { sampleRate: 48000 }),
      wavBytes(SAMPLES, { sampleRate: 8000 }),
      wavBytes(SAMPLES, { channels: 2 }),
      wavBytes(SAMPLES, { bitsPerSample: 8 }),
      wavBytes(SAMPLES, { format: 3, bitsPerSample: 32 }),
      new TextEncoder().encode("this is not a WAV file at all, only text"),
    ];
    for (const bytes of wrong) {
      expect(() => parsePcm16Wav(bytes)).toThrow(WavFormatError);
    }
  });
});
