import { createResampler, float32ToInt16, int16ToFloat32 } from "@amadeus/audio";
import { toSpokenForm } from "@amadeus/server/src/pipeline/spoken-form.js";

/**
 * A live STT for one clip. `SttClipTranscriber` in adapter-clients.ts wraps an `SttAdapter` in this type.
 * `samples16k` is mono PCM16 at 16 kHz. The result is the final transcript text.
 */
export interface ClipTranscriber {
  readonly name: string;
  transcribe(samples16k: Int16Array, signal: AbortSignal): Promise<string>;
}

/**
 * A live TTS for one text. `TtsTextSynthesizer` in adapter-clients.ts wraps a `TtsAdapter` in this type.
 * The result is mono PCM16 at 24 kHz, the TTS output format of the app.
 */
export interface TextSynthesizer {
  readonly name: string;
  synthesize(text: string, signal: AbortSignal): Promise<Int16Array>;
}

/**
 * The text that the TTS gets for a round-trip row: the spoken form of the app (G17).
 * For example, "Order 1042" becomes "Order 1 0 4 2".
 */
export function buildRoundTripInput(entry: { readonly text: string; readonly knownIds: readonly string[] }): string {
  return toSpokenForm(entry.text, entry.knownIds).spoken;
}

/** Resamples TTS output (mono PCM16, 24 kHz) to the STT input format (mono PCM16, 16 kHz). */
export function resample24kTo16k(samples24k: Int16Array): Int16Array {
  if (samples24k.length === 0) {
    return new Int16Array(0);
  }
  const resampler = createResampler({ inputRate: 24000, outputRate: 16000 });
  return float32ToInt16(resampler.process(int16ToFloat32(samples24k)));
}
