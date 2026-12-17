/**
 * Pure helpers that turn analyser samples into a smoothed level in [0, 1].
 * No I/O, no timers: the caller passes the elapsed time.
 */

/** Level 0 at or below this RMS level (dBFS). */
export const LEVEL_FLOOR_DB = -60;
/** Level 1 at or above this RMS level (dBFS). */
export const LEVEL_CEIL_DB = -12;

export interface SmoothingOptions {
  /** Time constant when the level rises (ms). */
  readonly attackMs: number;
  /** Time constant when the level falls (ms). */
  readonly releaseMs: number;
}

export const DEFAULT_SMOOTHING: SmoothingOptions = {
  attackMs: 60,
  releaseMs: 240,
};

/** Root mean square of time-domain samples in [-1, 1]. Returns 0 for no samples. */
export function rms(samples: ArrayLike<number>): number {
  const n = samples.length;
  if (n === 0) {
    return 0;
  }
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const s = samples[i] ?? 0;
    sum += s * s;
  }
  return Math.sqrt(sum / n);
}

/** Maps an RMS value to [0, 1] on a dB scale between floorDb and ceilDb. */
export function rmsToLevel(
  rmsValue: number,
  floorDb: number = LEVEL_FLOOR_DB,
  ceilDb: number = LEVEL_CEIL_DB,
): number {
  if (!Number.isFinite(rmsValue) || rmsValue <= 0 || ceilDb <= floorDb) {
    return 0;
  }
  const db = 20 * Math.log10(rmsValue);
  return clamp01((db - floorDb) / (ceilDb - floorDb));
}

/**
 * One-pole smoothing with separate attack and release time constants.
 * dtMs is the time since the previous call.
 */
export function smoothLevel(
  previous: number,
  target: number,
  dtMs: number,
  options: SmoothingOptions = DEFAULT_SMOOTHING,
): number {
  const safeTarget = clamp01(target);
  if (!(dtMs > 0)) {
    return previous;
  }
  const tau = safeTarget > previous ? options.attackMs : options.releaseMs;
  if (!(tau > 0)) {
    return safeTarget;
  }
  const alpha = 1 - Math.exp(-dtMs / tau);
  return previous + (safeTarget - previous) * alpha;
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}
