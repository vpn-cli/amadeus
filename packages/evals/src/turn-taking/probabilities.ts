import { parseWav } from "@amadeus/audio";
import type { VadAdapter } from "@amadeus/server/src/adapters/types.js";

/** The sample rate of the fixture clips and of Silero. */
export const CLIP_SAMPLE_RATE = 16_000;
/** One mic frame of the client: 20 ms. The server receives whole frames only. */
export const MIC_FRAME_SAMPLES = 320;
/** One Silero window: 32 ms. */
export const SILERO_WINDOW_SAMPLES = 512;

/** Thrown when a WAV file is not 16 kHz mono PCM16, or is not a WAV file. */
export class WavFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WavFormatError";
  }
}

export interface WindowProbabilities {
  /** The Silero probability of each 32 ms window. Window `k` covers `[32k, 32k + 32)` ms. */
  readonly probabilities: number[];
  /** The length of the WAV data in ms. */
  readonly durationMs: number;
}

/**
 * Gives the Silero probability of each 32 ms window of a WAV file, as the server computes it.
 *
 * - The function keeps `floor(N / 320) * 320` samples (whole mic frames), then makes `floor(samples / 512)` windows.
 * - It converts each sample with `int16 / 32768`, as `SileroVadSegmenter` does.
 * - It opens one VAD session, awaits each window before the next, and closes the session in all cases.
 */
export async function computeWindowProbabilities(wavBytes: Uint8Array, vad: VadAdapter): Promise<WindowProbabilities> {
  let wav: ReturnType<typeof parseWav>;
  try {
    wav = parseWav(wavBytes);
  } catch (err) {
    throw new WavFormatError(err instanceof Error ? err.message : String(err));
  }
  const { samples } = wav;
  if (wav.sampleRate !== CLIP_SAMPLE_RATE || wav.channels !== 1 || !(samples instanceof Int16Array)) {
    throw new WavFormatError(
      `The WAV must be 16000 Hz mono pcm16, got ${wav.sampleRate} Hz, ${wav.channels} channels, ${wav.format}`,
    );
  }

  const usableSamples = Math.floor(samples.length / MIC_FRAME_SAMPLES) * MIC_FRAME_SAMPLES;
  const windowCount = Math.floor(usableSamples / SILERO_WINDOW_SAMPLES);
  const probabilities: number[] = [];

  const session = await vad.open();
  try {
    for (let w = 0; w < windowCount; w += 1) {
      const window = new Float32Array(SILERO_WINDOW_SAMPLES);
      const offset = w * SILERO_WINDOW_SAMPLES;
      for (let i = 0; i < SILERO_WINDOW_SAMPLES; i += 1) {
        window[i] = (samples[offset + i] ?? 0) / 32768;
      }
      probabilities.push(await session.probability(window));
    }
  } finally {
    await session.close();
  }

  return { probabilities, durationMs: (samples.length * 1000) / CLIP_SAMPLE_RATE };
}
