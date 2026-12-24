// Reads a RIFF/WAVE file of 16 kHz mono PCM16 samples. This module has no I/O: it reads bytes only.

export class WavFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WavFormatError";
  }
}

export interface Pcm16Wav {
  readonly sampleRate: number;
  readonly samples: Int16Array;
}

const REQUIRED_SAMPLE_RATE = 16000;
const WAVE_FORMAT_PCM = 1;

function fourCc(view: DataView, offset: number): string {
  return String.fromCharCode(view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3));
}

/** Throws WavFormatError if the file is not RIFF/WAVE, PCM16, mono, 16000 Hz. */
export function parsePcm16Wav(bytes: Uint8Array): Pcm16Wav {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 12 || fourCc(view, 0) !== "RIFF" || fourCc(view, 8) !== "WAVE") {
    throw new WavFormatError("The file is not RIFF/WAVE.");
  }

  let format: { readonly code: number; readonly channels: number; readonly sampleRate: number; readonly bits: number } | undefined;
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const id = fourCc(view, offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (body + size > bytes.byteLength) {
      throw new WavFormatError(`The chunk "${id}" is longer than the file.`);
    }
    if (id === "fmt ") {
      if (size < 16) {
        throw new WavFormatError("The fmt chunk is shorter than 16 bytes.");
      }
      format = {
        code: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bits: view.getUint16(body + 14, true),
      };
    } else if (id === "data") {
      if (format === undefined) {
        throw new WavFormatError("The data chunk comes before the fmt chunk.");
      }
      if (format.code !== WAVE_FORMAT_PCM || format.bits !== 16) {
        throw new WavFormatError(`The samples are not PCM16 (format ${format.code}, ${format.bits} bits).`);
      }
      if (format.channels !== 1) {
        throw new WavFormatError(`The file has ${format.channels} channels, not 1.`);
      }
      if (format.sampleRate !== REQUIRED_SAMPLE_RATE) {
        throw new WavFormatError(`The sample rate is ${format.sampleRate} Hz, not ${REQUIRED_SAMPLE_RATE} Hz.`);
      }
      const samples = new Int16Array(Math.floor(size / 2));
      for (let i = 0; i < samples.length; i += 1) {
        samples[i] = view.getInt16(body + i * 2, true);
      }
      return { sampleRate: format.sampleRate, samples };
    }
    // A chunk of odd size has one pad byte.
    offset = body + size + (size % 2);
  }
  throw new WavFormatError("The file has no data chunk.");
}
