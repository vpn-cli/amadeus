import { describe, expect, it } from "vitest";
import {
  DEFAULT_RATE_LIMIT_MAX_KEYS,
  RATE_LIMIT_WINDOW_MS,
  RateLimiter,
  decideRateLimit,
  type RateLimitEntry,
  type RateLimitRule,
} from "./rate-limit.js";

describe("rate limit constants", () => {
  it("has a 60 s window and a default of 10000 keys", () => {
    expect(RATE_LIMIT_WINDOW_MS).toBe(60_000);
    expect(DEFAULT_RATE_LIMIT_MAX_KEYS).toBe(10_000);
  });
});

describe("decideRateLimit", () => {
  const rule: RateLimitRule = { limit: 2, windowMs: 60_000 };

  it("rule 1: an absent entry starts a window", () => {
    expect(decideRateLimit(undefined, 1_000, rule)).toEqual({
      allowed: true,
      entry: { windowStartMs: 1_000, count: 1 },
      retryAfterMs: 0,
    });
  });

  it("rule 2: a count below the limit is allowed and counted", () => {
    expect(decideRateLimit({ windowStartMs: 1_000, count: 1 }, 2_000, rule)).toEqual({
      allowed: true,
      entry: { windowStartMs: 1_000, count: 2 },
      retryAfterMs: 0,
    });
  });

  it("rule 3: a count at the limit is refused with the time to the end of the window", () => {
    expect(decideRateLimit({ windowStartMs: 1_000, count: 2 }, 3_000, rule)).toEqual({
      allowed: false,
      entry: { windowStartMs: 1_000, count: 2 },
      retryAfterMs: 58_000,
    });
  });

  it("rule 3: 1 ms before the end of the window is still refused", () => {
    expect(decideRateLimit({ windowStartMs: 1_000, count: 2 }, 60_999, rule)).toEqual({
      allowed: false,
      entry: { windowStartMs: 1_000, count: 2 },
      retryAfterMs: 1,
    });
  });

  it("rule 1: at the end of the window a new window starts", () => {
    expect(decideRateLimit({ windowStartMs: 1_000, count: 2 }, 61_000, rule)).toEqual({
      allowed: true,
      entry: { windowStartMs: 61_000, count: 1 },
      retryAfterMs: 0,
    });
  });

  it("does not change the input entry", () => {
    for (const [entry, nowMs] of [
      [{ windowStartMs: 1_000, count: 1 }, 2_000],
      [{ windowStartMs: 1_000, count: 2 }, 3_000],
      [{ windowStartMs: 1_000, count: 2 }, 61_000],
    ] as const) {
      const input: RateLimitEntry = Object.freeze({ ...entry });
      decideRateLimit(input, nowMs, rule);
      expect(input).toEqual(entry);
    }
  });

  it("allows exactly limit checks in one window", () => {
    const rule5: RateLimitRule = { limit: 5, windowMs: 1_000 };
    let entry: RateLimitEntry | undefined;
    const results: boolean[] = [];
    for (let i = 0; i < 7; i += 1) {
      const decision = decideRateLimit(entry, i, rule5);
      results.push(decision.allowed);
      entry = decision.entry;
    }
    expect(results).toEqual([true, true, true, true, true, false, false]);
  });
});

describe("RateLimiter", () => {
  it("example A: maxKeys 2 removes the key with the oldest window", () => {
    const a = new RateLimiter({ rule: { limit: 1, windowMs: 60_000 }, maxKeys: 2 });
    expect(a.check("a", 0).allowed).toBe(true);
    expect(a.check("b", 1).allowed).toBe(true);
    expect(a.check("c", 2).allowed).toBe(true);
    expect(a.size).toBe(2);
    expect(a.check("a", 3).allowed).toBe(true);
    expect(a.check("c", 4)).toEqual({
      allowed: false,
      entry: { windowStartMs: 2, count: 1 },
      retryAfterMs: 59_998,
    });
    expect(a.size).toBe(2);
  });

  it("example B: a new window moves the key, so the oldest window is removed", () => {
    const b = new RateLimiter({ rule: { limit: 1, windowMs: 1_000 }, maxKeys: 2 });
    expect(b.check("a", 0).allowed).toBe(true);
    expect(b.check("b", 500).allowed).toBe(true);
    expect(b.check("a", 1_000)).toEqual({
      allowed: true,
      entry: { windowStartMs: 1_000, count: 1 },
      retryAfterMs: 0,
    });
    expect(b.check("c", 1_500).allowed).toBe(true);
    expect(b.check("a", 1_501)).toEqual({
      allowed: false,
      entry: { windowStartMs: 1_000, count: 1 },
      retryAfterMs: 499,
    });
  });

  it("example C: the default maxKeys keeps one count for each key", () => {
    const c = new RateLimiter({ rule: { limit: 2, windowMs: 60_000 } });
    expect(c.check("a", 0).allowed).toBe(true);
    expect(c.check("a", 1).allowed).toBe(true);
    const third = c.check("a", 2);
    expect(third.allowed).toBe(false);
    expect(third.retryAfterMs).toBe(59_998);
    expect(c.check("b", 2).allowed).toBe(true);
    expect(c.size).toBe(2);
  });

  it("size is never more than maxKeys", () => {
    const maxKeys = 4;
    const limiter = new RateLimiter({ rule: { limit: 3, windowMs: 60_000 }, maxKeys });
    for (let i = 0; i < 50; i += 1) {
      limiter.check(`key-${i % 9}`, i);
      expect(limiter.size).toBeLessThanOrEqual(maxKeys);
    }
  });

  it("size counts the different keys while it is below maxKeys", () => {
    const limiter = new RateLimiter({ rule: { limit: 3, windowMs: 60_000 }, maxKeys: 10 });
    limiter.check("a", 0);
    limiter.check("b", 1);
    limiter.check("a", 2);
    limiter.check("c", 3);
    expect(limiter.size).toBe(3);
  });

  it("the default maxKeys holds 10000 keys and never more", () => {
    const limiter = new RateLimiter({ rule: { limit: 1, windowMs: 60_000 } });
    for (let i = 0; i < DEFAULT_RATE_LIMIT_MAX_KEYS; i += 1) {
      limiter.check(`key-${i}`, 0);
    }
    expect(limiter.size).toBe(DEFAULT_RATE_LIMIT_MAX_KEYS);
    limiter.check("one-more", 1);
    expect(limiter.size).toBe(DEFAULT_RATE_LIMIT_MAX_KEYS);
  });

  it("removes the key with the smallest windowStartMs when a time goes back", () => {
    const limiter = new RateLimiter({ rule: { limit: 1, windowMs: 60_000 }, maxKeys: 2 });
    limiter.check("late", 100);
    limiter.check("early", 50);
    // The store is full: "early" has the smallest window, so it is removed.
    limiter.check("new", 200);
    expect(limiter.size).toBe(2);
    expect(limiter.check("late", 201).allowed).toBe(false);
    expect(limiter.check("early", 202).allowed).toBe(true);
  });

  it("a refused check does not reset the window of the key", () => {
    const limiter = new RateLimiter({ rule: { limit: 1, windowMs: 1_000 } });
    expect(limiter.check("a", 0).allowed).toBe(true);
    expect(limiter.check("a", 400).allowed).toBe(false);
    expect(limiter.check("a", 999).retryAfterMs).toBe(1);
    expect(limiter.check("a", 1_000).allowed).toBe(true);
  });

  it("keys do not share counts", () => {
    const limiter = new RateLimiter({ rule: { limit: 1, windowMs: 60_000 } });
    expect(limiter.check("198.51.100.1", 0).allowed).toBe(true);
    expect(limiter.check("198.51.100.2", 0).allowed).toBe(true);
    expect(limiter.check("198.51.100.1", 1).allowed).toBe(false);
  });
});
