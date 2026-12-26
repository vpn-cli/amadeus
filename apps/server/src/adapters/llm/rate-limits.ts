/**
 * Process-wide rate-limit memory for LLM models.
 *
 * After a 429, or when the x-ratelimit headers of a response say that no request or
 * token is left, the registry keeps the time until which a model is at its limit.
 * A caller asks waitMs(key) before a request and skips the model while it is above 0.
 *
 * This module is pure: no I/O, no timers. The clock is injected (see the now option).
 */

export const LLM_RATE_LIMIT_DEFAULT_WAIT_MS = 15_000;
export const LLM_RATE_LIMIT_MAX_WAIT_MS = 86_400_000;

/** The part of the fetch Headers object that the registry reads. */
export interface RateLimitHeaders {
  get(name: string): string | null;
}

const RETRY_AFTER = "retry-after";
const COUNTERS = [
  { remaining: "x-ratelimit-remaining-requests", reset: "x-ratelimit-reset-requests" },
  { remaining: "x-ratelimit-remaining-tokens", reset: "x-ratelimit-reset-tokens" },
] as const;

const BARE_NUMBER = /^\d+(\.\d+)?$/;
const NUM = String.raw`(\d+(?:\.\d+)?)`;
/** Go duration: h, m, s, ms in this order, each 0 or 1 times. "m" not followed by "s" is minutes. */
const GO_DURATION = new RegExp(`^(?:${NUM}h)?(?:${NUM}m(?!s))?(?:${NUM}s)?(?:${NUM}ms)?$`);

/** Parses a retry-after value (seconds, or an HTTP date) to a wait in ms. */
export function parseRetryAfterMs(value: string | null, nowMs: number): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (BARE_NUMBER.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) return Math.max(0, date - nowMs);
  return null;
}

/** Parses a reset header (bare seconds, or a Go duration such as "2m59.56s") to ms. */
export function parseResetDurationMs(value: string | null): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (BARE_NUMBER.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const match = GO_DURATION.exec(trimmed);
  if (match === null) return null;
  const [, h, m, s, ms] = match;
  const total =
    Number(h ?? 0) * 3_600_000 + Number(m ?? 0) * 60_000 + Number(s ?? 0) * 1000 + Number(ms ?? 0);
  return Math.round(total);
}

/**
 * The registry key of one model of one provider endpoint. The optional key alias is
 * the name of the variable of the API key (for example GROQ_API_KEY_2), never its
 * value. With an alias, each key of a model has its own state. With no alias, the
 * key is the same as before.
 */
export function llmRateLimitKey(
  provider: string,
  baseUrl: string,
  model: string,
  keyAlias?: string,
): string {
  const key = `${provider}|${baseUrl}|${model}`;
  return keyAlias === undefined ? key : `${key}|${keyAlias}`;
}

export interface LlmRateLimitRegistryOptions {
  readonly now?: () => number;
  readonly defaultWaitMs?: number;
  readonly maxWaitMs?: number;
}

function isZeroRemaining(value: string | null): boolean {
  if (value === null) return false;
  const trimmed = value.trim();
  return /^\d+$/.test(trimmed) && Number(trimmed) === 0;
}

export class LlmRateLimitRegistry {
  private readonly now: () => number;
  private readonly defaultWaitMs: number;
  private readonly maxWaitMs: number;
  private readonly until = new Map<string, number>();

  constructor(options: LlmRateLimitRegistryOptions = {}) {
    this.now = options.now ?? Date.now;
    this.defaultWaitMs = options.defaultWaitMs ?? LLM_RATE_LIMIT_DEFAULT_WAIT_MS;
    this.maxWaitMs = options.maxWaitMs ?? LLM_RATE_LIMIT_MAX_WAIT_MS;
  }

  /** The time in ms until the model of this key is free again; 0 if it is free now. */
  waitMs(key: string): number {
    const until = this.until.get(key);
    if (until === undefined) return 0;
    const left = until - this.now();
    if (left <= 0) {
      this.until.delete(key);
      return 0;
    }
    return Math.ceil(left);
  }

  /** Records an HTTP 429. Gives the wait in ms that the headers (or the default) set. */
  noteRateLimited(key: string, headers: RateLimitHeaders): number {
    const nowMs = this.now();
    let wait = parseRetryAfterMs(headers.get(RETRY_AFTER), nowMs);
    if (wait === null) {
      wait = this.largestResetOfZeroCounters(headers, false);
    }
    wait = Math.min(wait ?? this.defaultWaitMs, this.maxWaitMs);
    this.extend(key, nowMs + wait);
    return wait;
  }

  /** Records a 2xx response. Gives the wait in ms if a counter is at 0, else 0. */
  noteResponse(key: string, headers: RateLimitHeaders): number {
    const largest = this.largestResetOfZeroCounters(headers, true);
    if (largest === null) return 0;
    const wait = Math.min(largest, this.maxWaitMs);
    if (wait > 0) this.extend(key, this.now() + wait);
    return wait;
  }

  /**
   * The largest reset value of the counters whose remaining header is 0, or null if no
   * such counter has a usable value. With useDefault, a counter at 0 with an absent or
   * invalid reset header counts as the default wait.
   */
  private largestResetOfZeroCounters(
    headers: RateLimitHeaders,
    useDefault: boolean,
  ): number | null {
    let largest: number | null = null;
    for (const counter of COUNTERS) {
      if (!isZeroRemaining(headers.get(counter.remaining))) continue;
      const reset = parseResetDurationMs(headers.get(counter.reset));
      const candidate = reset ?? (useDefault ? this.defaultWaitMs : null);
      if (candidate !== null && (largest === null || candidate > largest)) largest = candidate;
    }
    return largest;
  }

  /** Sets the end of the wait. A call never makes an existing wait shorter. */
  private extend(key: string, untilMs: number): void {
    const old = this.until.get(key);
    this.until.set(key, old === undefined ? untilMs : Math.max(old, untilMs));
  }
}
