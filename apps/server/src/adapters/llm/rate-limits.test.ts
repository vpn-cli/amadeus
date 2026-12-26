import { describe, expect, it } from "vitest";
import {
  LLM_RATE_LIMIT_DEFAULT_WAIT_MS,
  LLM_RATE_LIMIT_MAX_WAIT_MS,
  LlmRateLimitRegistry,
  llmRateLimitKey,
  parseResetDurationMs,
  parseRetryAfterMs,
  type RateLimitHeaders,
} from "./rate-limits.js";

/** Headers with a case-insensitive get(), as the Headers object of fetch. */
function headers(values: Record<string, string>): RateLimitHeaders {
  const lower = new Map<string, string>();
  for (const [name, value] of Object.entries(values)) {
    lower.set(name.toLowerCase(), value);
  }
  return { get: (name: string) => lower.get(name.toLowerCase()) ?? null };
}

/** A registry with an injected clock. The test moves clock.nowMs; no real time is used. */
function registryAt(startMs: number): {
  readonly clock: { nowMs: number };
  readonly registry: LlmRateLimitRegistry;
} {
  const clock = { nowMs: startMs };
  const registry = new LlmRateLimitRegistry({ now: () => clock.nowMs });
  return { clock, registry };
}

const KEY = llmRateLimitKey("groq", "http://127.0.0.1:1/openai/v1", "qwen/qwen3.8-27b");

describe("rate-limits constants and key", () => {
  it("has a default wait of 15000 ms and a maximum wait of 86400000 ms", () => {
    expect(LLM_RATE_LIMIT_DEFAULT_WAIT_MS).toBe(15_000);
    expect(LLM_RATE_LIMIT_MAX_WAIT_MS).toBe(86_400_000);
  });

  it("makes the key from the provider, the base URL and the model", () => {
    expect(llmRateLimitKey("groq", "https://example.test/v1", "openai/gpt-oss-20b")).toBe(
      "groq|https://example.test/v1|openai/gpt-oss-20b",
    );
  });

  it("adds the key alias at the end of the key; with no alias, the key is as before", () => {
    expect(
      llmRateLimitKey("groq", "https://example.test/v1", "openai/gpt-oss-20b", "GROQ_API_KEY_2"),
    ).toBe("groq|https://example.test/v1|openai/gpt-oss-20b|GROQ_API_KEY_2");
    expect(
      llmRateLimitKey("groq", "https://example.test/v1", "openai/gpt-oss-20b", undefined),
    ).toBe("groq|https://example.test/v1|openai/gpt-oss-20b");
  });
});

describe("parseResetDurationMs", () => {
  it("parses the Go duration form of the Groq reset headers", () => {
    expect(parseResetDurationMs("2m59.56s")).toBe(179_560);
    expect(parseResetDurationMs("7.66s")).toBe(7_660);
    expect(parseResetDurationMs("120ms")).toBe(120);
    expect(parseResetDurationMs("1h2m3s")).toBe(3_723_000);
    expect(parseResetDurationMs("1m")).toBe(60_000);
  });

  it("reads a bare number as seconds", () => {
    expect(parseResetDurationMs("12")).toBe(12_000);
    expect(parseResetDurationMs("1.5")).toBe(1_500);
  });

  it("gives null for null, empty and unknown text", () => {
    expect(parseResetDurationMs("abc")).toBeNull();
    expect(parseResetDurationMs("")).toBeNull();
    expect(parseResetDurationMs("   ")).toBeNull();
    expect(parseResetDurationMs(null)).toBeNull();
    expect(parseResetDurationMs("5x")).toBeNull();
    expect(parseResetDurationMs("1s2m")).toBeNull();
  });
});

describe("parseRetryAfterMs", () => {
  it("reads seconds", () => {
    expect(parseRetryAfterMs("7", 0)).toBe(7_000);
    expect(parseRetryAfterMs(" 7 ", 0)).toBe(7_000);
    expect(parseRetryAfterMs("1.5", 0)).toBe(1_500);
  });

  it("reads an HTTP date relative to now, and never gives a negative wait", () => {
    expect(parseRetryAfterMs("Thu, 01 Jan 1970 00:00:10 GMT", 4_000)).toBe(6_000);
    expect(parseRetryAfterMs("Thu, 01 Jan 1970 00:00:10 GMT", 20_000)).toBe(0);
  });

  it("gives null for null and for text that is not a number or a date", () => {
    expect(parseRetryAfterMs(null, 0)).toBeNull();
    expect(parseRetryAfterMs("soon", 0)).toBeNull();
  });
});

describe("LlmRateLimitRegistry", () => {
  it("gives 0 for an unknown key", () => {
    const { registry } = registryAt(1_000);
    expect(registry.waitMs(KEY)).toBe(0);
  });

  it("noteRateLimited with retry-after 7 at now 1000 gives 7000; the wait ends at now 8000", () => {
    const { clock, registry } = registryAt(1_000);
    expect(registry.noteRateLimited(KEY, headers({ "retry-after": "7" }))).toBe(7_000);
    expect(registry.waitMs(KEY)).toBe(7_000);
    clock.nowMs = 7_999;
    expect(registry.waitMs(KEY)).toBe(1);
    clock.nowMs = 8_000;
    expect(registry.waitMs(KEY)).toBe(0);
    // The expired key is deleted, so an earlier clock does not bring the wait back.
    clock.nowMs = 7_000;
    expect(registry.waitMs(KEY)).toBe(0);
  });

  it("rounds a part of a millisecond up in waitMs", () => {
    const { clock, registry } = registryAt(0);
    registry.noteRateLimited(KEY, headers({ "retry-after": "7" }));
    clock.nowMs = 6_999.5;
    expect(registry.waitMs(KEY)).toBe(1);
  });

  it("noteRateLimited with no retry-after uses the reset of a counter that is at 0", () => {
    const { registry } = registryAt(0);
    expect(
      registry.noteRateLimited(
        KEY,
        headers({
          "x-ratelimit-remaining-tokens": "0",
          "x-ratelimit-reset-tokens": "7.66s",
        }),
      ),
    ).toBe(7_660);
    expect(registry.waitMs(KEY)).toBe(7_660);
  });

  it("noteRateLimited ignores the reset of a counter that is not at 0, and takes the largest reset", () => {
    const a = registryAt(0);
    expect(
      a.registry.noteRateLimited(
        KEY,
        headers({
          "x-ratelimit-remaining-requests": "3",
          "x-ratelimit-reset-requests": "2m59.56s",
          "x-ratelimit-remaining-tokens": "0",
          "x-ratelimit-reset-tokens": "7.66s",
        }),
      ),
    ).toBe(7_660);
    const b = registryAt(0);
    expect(
      b.registry.noteRateLimited(
        KEY,
        headers({
          "x-ratelimit-remaining-requests": "0",
          "x-ratelimit-reset-requests": "2m59.56s",
          "x-ratelimit-remaining-tokens": "0",
          "x-ratelimit-reset-tokens": "7.66s",
        }),
      ),
    ).toBe(179_560);
  });

  it("noteRateLimited prefers retry-after to the reset headers", () => {
    const { registry } = registryAt(0);
    expect(
      registry.noteRateLimited(
        KEY,
        headers({
          "retry-after": "3",
          "x-ratelimit-remaining-requests": "0",
          "x-ratelimit-reset-requests": "2m59.56s",
        }),
      ),
    ).toBe(3_000);
  });

  it("noteRateLimited with no usable header gives the default wait of 15000 ms", () => {
    const a = registryAt(0);
    expect(a.registry.noteRateLimited(KEY, headers({}))).toBe(15_000);
    expect(a.registry.waitMs(KEY)).toBe(15_000);
    const b = registryAt(0);
    expect(
      b.registry.noteRateLimited(
        KEY,
        headers({ "retry-after": "soon", "x-ratelimit-remaining-tokens": "12" }),
      ),
    ).toBe(15_000);
  });

  it("cuts a wait above 86400000 ms to 86400000 ms", () => {
    const { registry } = registryAt(0);
    expect(registry.noteRateLimited(KEY, headers({ "retry-after": "90000" }))).toBe(86_400_000);
    expect(registry.waitMs(KEY)).toBe(86_400_000);
  });

  it("uses the defaultWaitMs and maxWaitMs options", () => {
    const clock = { nowMs: 0 };
    const registry = new LlmRateLimitRegistry({
      now: () => clock.nowMs,
      defaultWaitMs: 1_000,
      maxWaitMs: 5_000,
    });
    expect(registry.noteRateLimited("a", headers({}))).toBe(1_000);
    expect(registry.noteRateLimited("b", headers({ "retry-after": "60" }))).toBe(5_000);
    expect(registry.waitMs("b")).toBe(5_000);
  });

  it("a later, shorter note does not make the wait shorter", () => {
    const { clock, registry } = registryAt(0);
    registry.noteRateLimited(KEY, headers({ "retry-after": "60" }));
    expect(registry.noteRateLimited(KEY, headers({ "retry-after": "5" }))).toBe(5_000);
    expect(registry.waitMs(KEY)).toBe(60_000);
    expect(
      registry.noteResponse(
        KEY,
        headers({
          "x-ratelimit-remaining-tokens": "0",
          "x-ratelimit-reset-tokens": "7.66s",
        }),
      ),
    ).toBe(7_660);
    expect(registry.waitMs(KEY)).toBe(60_000);
    clock.nowMs = 10_000;
    expect(registry.waitMs(KEY)).toBe(50_000);
  });

  it("noteResponse with remaining-requests 0 and reset-requests 2m59.56s gives 179560", () => {
    const { registry } = registryAt(0);
    expect(
      registry.noteResponse(
        KEY,
        headers({
          "x-ratelimit-remaining-requests": "0",
          "x-ratelimit-reset-requests": "2m59.56s",
          "x-ratelimit-remaining-tokens": "7000",
          "x-ratelimit-reset-tokens": "7.66s",
        }),
      ),
    ).toBe(179_560);
    expect(registry.waitMs(KEY)).toBe(179_560);
  });

  it("noteResponse with remaining values above 0 gives 0 and sets no wait", () => {
    const { registry } = registryAt(0);
    expect(
      registry.noteResponse(
        KEY,
        headers({
          "x-ratelimit-remaining-requests": "5",
          "x-ratelimit-reset-requests": "2m59.56s",
          "x-ratelimit-remaining-tokens": "100",
          "x-ratelimit-reset-tokens": "7.66s",
        }),
      ),
    ).toBe(0);
    expect(registry.waitMs(KEY)).toBe(0);
    expect(registry.noteResponse(KEY, headers({}))).toBe(0);
    expect(registry.waitMs(KEY)).toBe(0);
  });

  it("noteResponse uses the default wait when the reset header of a counter at 0 is absent or invalid", () => {
    const a = registryAt(0);
    expect(
      a.registry.noteResponse(KEY, headers({ "x-ratelimit-remaining-requests": "0" })),
    ).toBe(15_000);
    const b = registryAt(0);
    expect(
      b.registry.noteResponse(
        KEY,
        headers({
          "x-ratelimit-remaining-tokens": "0",
          "x-ratelimit-reset-tokens": "abc",
        }),
      ),
    ).toBe(15_000);
  });

  it("keeps a separate wait for each key", () => {
    const { registry } = registryAt(0);
    const other = llmRateLimitKey("groq", "http://127.0.0.1:1/openai/v1", "openai/gpt-oss-20b");
    registry.noteRateLimited(KEY, headers({ "retry-after": "7" }));
    expect(registry.waitMs(KEY)).toBe(7_000);
    expect(registry.waitMs(other)).toBe(0);
  });

  it("keeps a separate wait for each key alias of the same model", () => {
    const { registry } = registryAt(0);
    const base = ["groq", "http://127.0.0.1:1/openai/v1", "qwen/qwen3.8-27b"] as const;
    const keyOne = llmRateLimitKey(...base, "GROQ_API_KEY");
    const keyTwo = llmRateLimitKey(...base, "GROQ_API_KEY_2");
    registry.noteRateLimited(keyOne, headers({ "retry-after": "60" }));
    expect(registry.waitMs(keyOne)).toBe(60_000);
    expect(registry.waitMs(keyTwo)).toBe(0);
    expect(registry.waitMs(KEY)).toBe(0);
  });
});
