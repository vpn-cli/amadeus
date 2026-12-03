export const CLIP_SAMPLE_RATE = 24_000;
export const CLIP_BYTES_PER_SAMPLE = 2;
export const CLIP_BYTES_PER_MS = (CLIP_SAMPLE_RATE * CLIP_BYTES_PER_SAMPLE) / 1000; // 48
export const DEFAULT_SILENCE_DBFS = -50;
export const DEFAULT_MAX_START_SILENCE_MS = 20;
export const DEFAULT_MAX_END_SILENCE_MS = 50;
export const DEFAULT_FADE_MS = 5;

export interface ClipSilenceMeasurement {
  readonly bytes: number;
  readonly durationMs: number;
  readonly leadingSilenceMs: number;
  readonly trailingSilenceMs: number;
  readonly leadingSamples: number;
  readonly trailingSamples: number;
}

export interface TrimClipOptions {
  readonly sampleRate?: number;
  readonly silenceDbfs?: number;
  readonly maxStartSilenceMs?: number;
  readonly maxEndSilenceMs?: number;
  readonly fadeMs?: number;
}

function silenceAmplitudeThreshold(silenceDbfs: number): number {
  return 32_768 * Math.pow(10, silenceDbfs / 20);
}

function findNonSilentBounds(
  view: DataView,
  totalSamples: number,
  threshold: number,
): { readonly firstNonSilent: number; readonly lastNonSilent: number } {
  let firstNonSilent = -1;
  for (let i = 0; i < totalSamples; i += 1) {
    if (Math.abs(view.getInt16(i * 2, true)) >= threshold) {
      firstNonSilent = i;
      break;
    }
  }
  if (firstNonSilent === -1) {
    return { firstNonSilent: -1, lastNonSilent: -1 };
  }
  let lastNonSilent = firstNonSilent;
  for (let i = totalSamples - 1; i >= firstNonSilent; i -= 1) {
    if (Math.abs(view.getInt16(i * 2, true)) >= threshold) {
      lastNonSilent = i;
      break;
    }
  }
  return { firstNonSilent, lastNonSilent };
}

/**
 * Measures leading and trailing silence (< -50 dBFS by default) in 24 kHz mono PCM16LE audio.
 */
export function measureClipSilence(
  pcm24k: Uint8Array,
  options: Pick<TrimClipOptions, "sampleRate" | "silenceDbfs"> = {},
): ClipSilenceMeasurement {
  const sampleRate = options.sampleRate ?? CLIP_SAMPLE_RATE;
  const silenceDbfs = options.silenceDbfs ?? DEFAULT_SILENCE_DBFS;
  const evenBytes = pcm24k.byteLength & ~1;
  const totalSamples = evenBytes / 2;
  const samplesPerMs = sampleRate / 1000;
  const view = new DataView(pcm24k.buffer, pcm24k.byteOffset, evenBytes);
  const threshold = silenceAmplitudeThreshold(silenceDbfs);
  const { firstNonSilent, lastNonSilent } = findNonSilentBounds(
    view,
    totalSamples,
    threshold,
  );

  if (firstNonSilent === -1) {
    return {
      bytes: evenBytes,
      durationMs: totalSamples / samplesPerMs,
      leadingSilenceMs: totalSamples / samplesPerMs,
      trailingSilenceMs: totalSamples / samplesPerMs,
      leadingSamples: totalSamples,
      trailingSamples: totalSamples,
    };
  }

  const leadingSamples = firstNonSilent;
  const trailingSamples = totalSamples - 1 - lastNonSilent;
  return {
    bytes: evenBytes,
    durationMs: totalSamples / samplesPerMs,
    leadingSilenceMs: leadingSamples / samplesPerMs,
    trailingSilenceMs: trailingSamples / samplesPerMs,
    leadingSamples,
    trailingSamples,
  };
}

/**
 * Pure clip trimmer for 24 kHz mono PCM16LE audio:
 * - keeps at most 20 ms of silence (< -50 dBFS) at the start
 * - keeps at most 50 ms of silence (< -50 dBFS) at the end
 * - applies a 5 ms linear fade-in and fade-out
 * - always returns an even byte count
 */
export function trimClipSilence(
  pcm24k: Uint8Array,
  options: TrimClipOptions = {},
): Uint8Array {
  const sampleRate = options.sampleRate ?? CLIP_SAMPLE_RATE;
  const silenceDbfs = options.silenceDbfs ?? DEFAULT_SILENCE_DBFS;
  const maxStartSilenceMs =
    options.maxStartSilenceMs ?? DEFAULT_MAX_START_SILENCE_MS;
  const maxEndSilenceMs = options.maxEndSilenceMs ?? DEFAULT_MAX_END_SILENCE_MS;
  const fadeMs = options.fadeMs ?? DEFAULT_FADE_MS;

  const evenBytes = pcm24k.byteLength & ~1;
  const totalSamples = evenBytes / 2;
  if (totalSamples === 0) {
    return new Uint8Array(0);
  }

  const inView = new DataView(pcm24k.buffer, pcm24k.byteOffset, evenBytes);
  const threshold = silenceAmplitudeThreshold(silenceDbfs);
  const { firstNonSilent, lastNonSilent } = findNonSilentBounds(
    inView,
    totalSamples,
    threshold,
  );
  if (firstNonSilent === -1) {
    return new Uint8Array(0);
  }

  const maxStartSamples = Math.max(
    0,
    Math.floor((maxStartSilenceMs * sampleRate) / 1000),
  );
  const maxEndSamples = Math.max(
    0,
    Math.floor((maxEndSilenceMs * sampleRate) / 1000),
  );
  const fadeSamples = Math.max(0, Math.round((fadeMs * sampleRate) / 1000));

  const startSample = Math.max(0, firstNonSilent - maxStartSamples);
  const endSample = Math.min(totalSamples, lastNonSilent + 1 + maxEndSamples);
  const outSamples = Math.max(0, endSample - startSample);
  const out = new Uint8Array(outSamples * 2);
  const outView = new DataView(out.buffer, out.byteOffset, out.byteLength);

  for (let i = 0; i < outSamples; i += 1) {
    const sample = inView.getInt16((startSample + i) * 2, true);
    let gain = 1;
    if (fadeSamples > 0) {
      if (i < fadeSamples) {
        gain *= i / fadeSamples;
      }
      const fromEnd = outSamples - 1 - i;
      if (fromEnd < fadeSamples) {
        gain *= fromEnd / fadeSamples;
      }
    }
    const scaled = Math.max(-32_768, Math.min(32_767, Math.round(sample * gain)));
    outView.setInt16(i * 2, scaled, true);
  }

  return out;
}
