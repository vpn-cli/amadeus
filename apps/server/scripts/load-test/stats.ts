import type { Summary } from "./types.js";

/** Rounds to one decimal place. */
export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * The nearest-rank percentile: the item at index ceil(p / 100 * n) - 1 of a sorted copy.
 * An empty list gives null. It does not change the input and does not round.
 * @throws RangeError if p <= 0, if p > 100 or if a value is not finite.
 */
export function percentile(values: readonly number[], p: number): number | null {
  if (!Number.isFinite(p) || p <= 0 || p > 100) {
    throw new RangeError(`percentile: p must be in (0, 100], got ${p}`);
  }
  for (const value of values) {
    if (!Number.isFinite(value)) throw new RangeError(`percentile: each value must be finite, got ${value}`);
  }
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.max(0, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index] ?? null;
}

function rounded(value: number | null): number | null {
  return value === null ? null : round1(value);
}

/** The n, p50, p95, p99 and max of a list. Each statistic is rounded to one decimal place. */
export function summarize(values: readonly number[]): Summary {
  return {
    n: values.length,
    p50: rounded(percentile(values, 50)),
    p95: rounded(percentile(values, 95)),
    p99: rounded(percentile(values, 99)),
    max: rounded(percentile(values, 100)),
  };
}
