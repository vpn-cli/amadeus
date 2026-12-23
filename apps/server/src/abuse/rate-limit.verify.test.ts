import { describe, expect, it } from "vitest";
import {
  DEFAULT_RATE_LIMIT_MAX_KEYS,
  RATE_LIMIT_WINDOW_MS,
  RateLimiter,
  decideRateLimit,
  type RateLimitEntry,
  type RateLimitRule,
} from "./rate-limit.js";

describe("verify S1: rate limit constants", () => {
  it("RATE_LIMIT_WINDOW_MS is 60000 and DEFAULT_RATE_LIMIT_MAX_KEYS is 10000", () => {
    expect(RATE_LIMIT_WINDOW_MS).toBe(60_000);
    expect(DEFAULT_RATE_LIMIT_MAX_KEYS).toBe(10_000);
  });
});

describe("verify S1: decideRateLimit", () => {
  const rule: RateLimitRule = { limit: 2, windowMs: 60_000 };

  it("starts a window for an absent entry", () => {
    expect(decideRateLimit(undefined, 1_000, rule)).toEqual({
      allowed: true,
      entry: { windowStartMs: 1_000, count: 1 },
      retryAfterMs: 0,
    });
  });

  const cases: ReadonlyArray<
    readonly [RateLimitEntry, number, { allowed: boolean; entry: RateLimitEntry; retryAfterMs: number }]
  > = [
    [
      { windowStartMs: 1_000, count: 1 },
      2_000,
      { allowed: true, entry: { windowStartMs: 1_000, count: 2 }, retryAfterMs: 0 },
    ],
    [
      { windowStartMs: 1_000, count: 2 },
      3_000,
      { allowed: false, entry: { windowStartMs: 1_000, count: 2 }, retryAfterMs: 58_000 },
    ],
    [
      { windowStartMs: 1_000, count: 2 },
      60_999,
      { allowed: false, entry: { windowStartMs: 1_000, count: 2 }, retryAfterMs: 1 },
    ],
    [
      { windowStartMs: 1_000, count: 2 },
      61_000,
      { allowed: true, entry: { windowStartMs: 61_000, count: 1 }, retryAfterMs: 0 },
    ],
  ];

  it.each(cases)(
    "decideRateLimit(%j, %d, rule) gives the example result and does not change the entry",
    (entry, nowMs, expected) => {
      const input = Object.freeze({ ...entry });
      const decision = decideRateLimit(input, nowMs, rule);
      expect(decision).toEqual(expected);
      expect(input).toEqual(entry);
    },
  );

  it("gives the same result for the same arguments", () => {
    const entry: RateLimitEntry = { windowStartMs: 1_000, count: 2 };
    const first = decideRateLimit(entry, 3_000, rule);
    const second = decideRateLimit(entry, 3_000, rule);
    expect(second).toEqual(first);
    expect(entry).toEqual({ windowStartMs: 1_000, count: 2 });
  });
});

describe("verify S1: RateLimiter", () => {
  it("example A: maxKeys 2 removes the key with the oldest window", () => {
    const a = new RateLimiter({ rule: { limit: 1, windowMs: 60_000 }, maxKeys: 2 });
    expect(a.check("a", 0).allowed).toBe(true);
    expect(a.size).toBeLessThanOrEqual(2);
    expect(a.check("b", 1).allowed).toBe(true);
    expect(a.size).toBeLessThanOrEqual(2);
    expect(a.check("c", 2).allowed).toBe(true);
    expect(a.size).toBe(2);
    expect(a.check("a", 3).allowed).toBe(true);
    expect(a.size).toBeLessThanOrEqual(2);
    expect(a.check("c", 4)).toEqual({
      allowed: false,
      entry: { windowStartMs: 2, count: 1 },
      retryAfterMs: 59_998,
    });
    expect(a.size).toBe(2);
  });

  it("example B: a new window moves the key, and the oldest window is removed", () => {
    const b = new RateLimiter({ rule: { limit: 1, windowMs: 1_000 }, maxKeys: 2 });
    expect(b.check("a", 0).allowed).toBe(true);
    expect(b.check("b", 500).allowed).toBe(true);
    expect(b.size).toBeLessThanOrEqual(2);
    expect(b.check("a", 1_000)).toEqual({
      allowed: true,
      entry: { windowStartMs: 1_000, count: 1 },
      retryAfterMs: 0,
    });
    expect(b.size).toBeLessThanOrEqual(2);
    expect(b.check("c", 1_500).allowed).toBe(true);
    expect(b.size).toBeLessThanOrEqual(2);
    expect(b.check("a", 1_501)).toEqual({
      allowed: false,
      entry: { windowStartMs: 1_000, count: 1 },
      retryAfterMs: 499,
    });
    expect(b.size).toBeLessThanOrEqual(2);
  });

  it("example C: the default maxKeys, one count for each key", () => {
    const c = new RateLimiter({ rule: { limit: 2, windowMs: 60_000 } });
    expect(c.check("a", 0).allowed).toBe(true);
    expect(c.check("a", 1).allowed).toBe(true);
    const third = c.check("a", 2);
    expect(third.allowed).toBe(false);
    expect(third.retryAfterMs).toBe(59_998);
    expect(c.check("b", 2).allowed).toBe(true);
    expect(c.size).toBe(2);
  });

  it("size is never more than maxKeys with more different keys than maxKeys", () => {
    const maxKeys = 3;
    const limiter = new RateLimiter({ rule: { limit: 5, windowMs: 60_000 }, maxKeys });
    for (let i = 0; i < 20; i += 1) {
      expect(limiter.check(`198.51.100.${i}`, i).allowed).toBe(true);
      expect(limiter.size).toBeLessThanOrEqual(maxKeys);
      if (i + 1 <= maxKeys) {
        expect(limiter.size).toBe(i + 1);
      }
    }
  });

  it("the default maxKeys stores 10000 keys and never more", () => {
    const limiter = new RateLimiter({ rule: { limit: 1, windowMs: 60_000 } });
    for (let i = 0; i < 10_000; i += 1) {
      limiter.check(`key-${i}`, 0);
    }
    expect(limiter.size).toBe(10_000);
    for (let i = 10_000; i < 10_050; i += 1) {
      expect(limiter.check(`key-${i}`, 1).allowed).toBe(true);
      expect(limiter.size).toBeLessThanOrEqual(10_000);
    }
  });
});
