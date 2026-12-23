/**
 * Fixed-window rate limit of the abuse guard. The time is a parameter, so the rule
 * and the limiter read no clock and do no I/O.
 */

export const RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_RATE_LIMIT_MAX_KEYS = 10_000;

export interface RateLimitRule {
  /** The maximum number of allowed checks in one window. */
  readonly limit: number;
  readonly windowMs: number;
}

export interface RateLimitEntry {
  readonly windowStartMs: number;
  readonly count: number;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  /** The entry to store for the key after this decision. */
  readonly entry: RateLimitEntry;
  /** 0 when allowed; else the time in ms until the window of the entry is over. */
  readonly retryAfterMs: number;
}

/**
 * Applies the fixed-window rule to one entry. It does not change the input entry.
 */
export function decideRateLimit(
  entry: RateLimitEntry | undefined,
  nowMs: number,
  rule: RateLimitRule,
): RateLimitDecision {
  if (entry === undefined || nowMs - entry.windowStartMs >= rule.windowMs) {
    return { allowed: true, entry: { windowStartMs: nowMs, count: 1 }, retryAfterMs: 0 };
  }
  if (entry.count < rule.limit) {
    return {
      allowed: true,
      entry: { windowStartMs: entry.windowStartMs, count: entry.count + 1 },
      retryAfterMs: 0,
    };
  }
  return {
    allowed: false,
    entry: { windowStartMs: entry.windowStartMs, count: entry.count },
    retryAfterMs: entry.windowStartMs + rule.windowMs - nowMs,
  };
}

export interface RateLimiterOptions {
  readonly rule: RateLimitRule;
  /** The maximum number of stored keys. Default: DEFAULT_RATE_LIMIT_MAX_KEYS. */
  readonly maxKeys?: number;
}

/**
 * Keeps one entry for each key, with a fixed upper bound on the number of keys.
 *
 * When a new key comes and the store is full, the key with the smallest
 * windowStartMs is removed first. A key is moved to the end of the Map each time
 * its window starts again. Thus, while the times are non-decreasing, the first key
 * of the Map has the oldest window. If a time goes back, the limiter finds the
 * oldest window with a scan.
 */
export class RateLimiter {
  private readonly rule: RateLimitRule;
  private readonly maxKeys: number;
  private readonly entries = new Map<string, RateLimitEntry>();
  private lastWindowStartMs = Number.NEGATIVE_INFINITY;
  private ordered = true;

  constructor(options: RateLimiterOptions) {
    this.rule = options.rule;
    this.maxKeys = options.maxKeys ?? DEFAULT_RATE_LIMIT_MAX_KEYS;
  }

  get size(): number {
    return this.entries.size;
  }

  check(key: string, nowMs: number): RateLimitDecision {
    const stored = this.entries.get(key);
    const decision = decideRateLimit(stored, nowMs, this.rule);
    if (stored === undefined) {
      while (this.entries.size >= this.maxKeys && this.entries.size > 0) {
        this.removeOldest();
      }
      this.store(key, decision.entry);
    } else if (decision.entry.windowStartMs !== stored.windowStartMs) {
      this.entries.delete(key);
      this.store(key, decision.entry);
    } else {
      this.entries.set(key, decision.entry);
    }
    return decision;
  }

  private store(key: string, entry: RateLimitEntry): void {
    if (entry.windowStartMs < this.lastWindowStartMs) {
      this.ordered = false;
    } else {
      this.lastWindowStartMs = entry.windowStartMs;
    }
    this.entries.set(key, entry);
  }

  private removeOldest(): void {
    let oldestKey: string | undefined;
    let oldestStartMs = Number.POSITIVE_INFINITY;
    for (const [key, entry] of this.entries) {
      if (oldestKey === undefined || entry.windowStartMs < oldestStartMs) {
        oldestKey = key;
        oldestStartMs = entry.windowStartMs;
      }
      if (this.ordered) break;
    }
    if (oldestKey !== undefined) this.entries.delete(oldestKey);
  }
}
