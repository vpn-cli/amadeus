/** The z value of a 95% interval. */
export const Z_95 = 1.96;

/** One Silero window: 512 samples at 16 kHz (32 ms). */
const WINDOW_SAMPLES = 512;
const SAMPLES_PER_MS = 16;
const WINDOW_MS = WINDOW_SAMPLES / SAMPLES_PER_MS;

/** The middle value. For an even count, the mean of the two middle values. `null` for no values. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] ?? 0;
  return sorted.length % 2 === 1 ? upper : ((sorted[middle - 1] ?? 0) + upper) / 2;
}

/**
 * The nearest-rank percentile: the value at index `ceil(percent * n / 100) - 1` of the sorted values.
 * `percent` is in `(0, 100]`. `null` for no values.
 */
export function percentileNearestRank(values: readonly number[], percent: number): number | null {
  if (!(percent > 0 && percent <= 100)) {
    throw new RangeError(`percent must be in (0, 100], got ${percent}`);
  }
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  // percent * n is an integer for integer percents, so the division is exact.
  const rank = Math.ceil((percent * sorted.length) / 100);
  return sorted[Math.max(rank, 1) - 1] ?? null;
}

export interface RateInterval {
  readonly low: number;
  readonly high: number;
}

/** The Wilson score interval of `k` successes in `n` trials. `null` if `n` is 0. */
export function wilsonInterval(k: number, n: number, z: number = Z_95): RateInterval | null {
  if (!Number.isInteger(k) || !Number.isInteger(n) || k < 0 || n < 0 || k > n) {
    throw new RangeError(`Invalid counts: k=${k}, n=${n}`);
  }
  if (n === 0) {
    return null;
  }
  const p = k / n;
  const z2 = z * z;
  const denominator = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denominator;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denominator;
  return { low: Math.max(0, center - half), high: Math.min(1, center + half) };
}

/**
 * The end-of-turn silence that the server segmenter applies for a config value of `endSilenceMs`.
 * The segmenter decides only at the end of a window, and the first silent window already gives 32 ms.
 * Thus the effective value is `ceil(endSilenceMs / 32) * 32` for a whole number of ms, and 32 or more.
 * The function uses the sample arithmetic of `apps/server/src/vad/segmenter.ts`.
 */
export function effectiveEndSilenceMs(endSilenceMs: number): number {
  if (!(endSilenceMs >= 0)) {
    throw new RangeError(`endSilenceMs must be 0 or more, got ${endSilenceMs}`);
  }
  const samples = Math.round(endSilenceMs * SAMPLES_PER_MS);
  return Math.max(WINDOW_MS, Math.ceil(samples / WINDOW_SAMPLES) * WINDOW_MS);
}
