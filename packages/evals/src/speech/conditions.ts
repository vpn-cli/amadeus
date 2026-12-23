import { float32ToInt16, meanPower, mixAtSnr } from "@amadeus/audio";
import type { SpeechSet } from "./speech-set.js";

/** The id of the condition with no noise. */
export const SPEECH_CLEAN_CONDITION_ID = "clean";

/** One audio condition of the speech run: no noise, or one noise source at one SNR. */
export type SpeechCondition =
  | { readonly id: typeof SPEECH_CLEAN_CONDITION_ID; readonly noiseId: null; readonly snrDb: null }
  | { readonly id: string; readonly noiseId: string; readonly snrDb: number };

/**
 * The conditions of a speech set: `clean` first, then one condition for each noise source and each SNR,
 * in the sequence of the file. The id of a noise condition is `<noiseId>-<snr>db`, for example `white-10db`.
 */
export function listSpeechConditions(set: Pick<SpeechSet, "noise" | "snrDb">): SpeechCondition[] {
  const conditions: SpeechCondition[] = [{ id: SPEECH_CLEAN_CONDITION_ID, noiseId: null, snrDb: null }];
  for (const noise of set.noise) {
    for (const snrDb of set.snrDb) {
      conditions.push({ id: `${noise.id}-${snrDb}db`, noiseId: noise.id, snrDb });
    }
  }
  return conditions;
}

/**
 * Makes the STT input of one clip in one condition: `padMs` of silence before and after the speech,
 * then the noise at the SNR of the condition, as mono PCM16.
 *
 * The SNR uses the power of the speech without the pads, so the pads do not change the SNR.
 * The noise starts at sample 0 and also covers the pads.
 */
export function renderSpeechClip(
  speech: Float32Array,
  condition: SpeechCondition,
  noise: Float32Array | null,
  options: { readonly sampleRate: number; readonly padMs: number },
): Int16Array {
  const pad = Math.round((options.padMs * options.sampleRate) / 1000);
  const padded = new Float32Array(speech.length + 2 * pad);
  padded.set(speech, pad);

  if (condition.noiseId === null) {
    return float32ToInt16(padded);
  }
  if (noise === null) {
    throw new Error(`The condition ${condition.id} needs the samples of noise ${condition.noiseId}.`);
  }
  const mixed = mixAtSnr(padded, noise, condition.snrDb, { signalPower: meanPower(speech), noiseOffset: 0 });
  return float32ToInt16(mixed.samples);
}
