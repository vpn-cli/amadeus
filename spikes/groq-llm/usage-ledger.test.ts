import { describe, expect, it } from "vitest";
import {
  DEFAULT_TOKENS_PER_REQUEST,
  GROQ_TPD_LIMIT,
  computeModelTokenBudget,
  computeTurnSleepMs,
  computeUsageLast24hForAliasModel,
  estimateMedianTokensForModel,
  evaluateGeminiBudget,
  evaluateGroqTokenBudgets,
  getLedgerCoverageInfo,
  inferDefaultKeyAlias,
  parseAssumeUsedArgs,
  parseUsageLedger,
  parseRpdScopeFlag,
  resolveEntryKeyAlias,
  countChatRequestsLast24h,
  evaluateRpdBudget,
  GROQ_RPD_LIMIT,
  type UsageLedgerEntry,
} from "./usage-ledger.js";

describe("S5 requests-per-day (RPD) budget", () => {
  const MODEL = "qwen/qwen3.8-27b";
  const NOW = Date.parse("2026-12-17T18:00:00.000Z");
  const at = (minutesAgo: number): string => new Date(NOW - minutesAgo * 60_000).toISOString();
  const entry = (
    minutesAgo: number,
    keyAlias: string,
    extra: Partial<UsageLedgerEntry> = {},
  ): UsageLedgerEntry => ({
    ts: at(minutesAgo),
    keyAlias,
    model: MODEL,
    prompt_tokens: 500,
    completion_tokens: 20,
    total_tokens: 520,
    ...extra,
  });

  const entries: UsageLedgerEntry[] = [
    entry(10, "groq:2"),
    entry(20, "groq:2"),
    entry(30, "groq:3"),
    entry(31, "groq:3", { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, http_status: 429 }),
    entry(40, "groq:3", { estimated: true }),
    entry(25 * 60, "groq:3"),
    { ...entry(5, "groq:3"), model: "openai/gpt-oss-120b" },
  ];

  it("counts chat requests of all key aliases by default, including 429 retries, in the last 24 h", () => {
    expect(countChatRequestsLast24h(entries, MODEL, "all", "groq:3", NOW)).toBe(5);
    expect(countChatRequestsLast24h(entries, MODEL, "key", "groq:3", NOW)).toBe(3);
    expect(countChatRequestsLast24h(entries, MODEL, "key", "groq:2", NOW)).toBe(2);
  });

  it("stops when planned + 10% is more than the remaining requests", () => {
    expect(GROQ_RPD_LIMIT).toBe(100);
    const ok = evaluateRpdBudget(entries, { model: MODEL, keyAlias: "groq:3", plannedRequests: 40, nowMs: NOW });
    expect(ok).toMatchObject({
      scope: "all",
      usedRequests24h: 5,
      remainingRequests: 95,
      plannedWithRetries: 44,
      withinLimit: true,
    });

    const stop = evaluateRpdBudget(entries, {
      model: MODEL,
      keyAlias: "groq:3",
      plannedRequests: 90,
      nowMs: NOW,
    });
    expect(stop).toMatchObject({ remainingRequests: 95, plannedWithRetries: 99, withinLimit: false });

    const keyScope = evaluateRpdBudget(entries, {
      model: MODEL,
      keyAlias: "groq:3",
      plannedRequests: 88,
      scope: "key",
      nowMs: NOW,
    });
    expect(keyScope).toMatchObject({
      scope: "key",
      usedRequests24h: 3,
      remainingRequests: 97,
      plannedWithRetries: 97,
      withinLimit: true,
    });

    const exhausted = evaluateRpdBudget(
      Array.from({ length: 100 }, (_, i) => entry(i, "groq:2")),
      { model: MODEL, keyAlias: "groq:3", plannedRequests: 1, nowMs: NOW },
    );
    expect(exhausted).toMatchObject({ usedRequests24h: 100, remainingRequests: 0, withinLimit: false });
  });

  it("parses http_status entries and excludes them from the token median", () => {
    const parsed = parseUsageLedger(
      [
        JSON.stringify(entry(1, "groq:3")),
        JSON.stringify(entry(2, "groq:3", { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, http_status: 429 })),
        JSON.stringify(entry(3, "groq:3", { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, http_status: 429 })),
      ].join("\n"),
    );
    expect(parsed).toHaveLength(3);
    expect(parsed[1]!.http_status).toBe(429);
    expect(estimateMedianTokensForModel(parsed, MODEL)).toEqual({
      tokens: 520,
      source: "ledger_median",
      samples: 1,
    });
  });

  it("parses --rpd-scope", () => {
    expect(parseRpdScopeFlag(null)).toBe("all");
    expect(parseRpdScopeFlag("key")).toBe("key");
    expect(parseRpdScopeFlag("all")).toBe("all");
    expect(() => parseRpdScopeFlag("org")).toThrow(/expected all or key/);
  });
});

describe("usage-ledger", () => {
  it("parses JSONL entries and skips blank or malformed lines", () => {
    const raw = [
      JSON.stringify({
        ts: "2026-11-28T10:00:00.000Z",
        model: "openai/gpt-oss-120b",
        prompt_tokens: 300,
        completion_tokens: 100,
        total_tokens: 400,
      }),
      "",
      "{not-json",
      JSON.stringify({
        ts: "2026-11-28T10:01:00.000Z",
        model: "qwen/qwen3.8-27b",
        prompt_tokens: 310,
        completion_tokens: 90,
        total_tokens: 400,
      }),
    ].join("\n");

    const parsed = parseUsageLedger(raw);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.model).toBe("openai/gpt-oss-120b");
    expect(parsed[1]?.total_tokens).toBe(400);
  });

  it("defaults to 600 tokens/request when the ledger has no entries for a model", () => {
    const nowMs = Date.parse("2026-11-28T14:00:00.000Z");
    const budget = computeModelTokenBudget([], "openai/gpt-oss-120b", 75, nowMs);
    expect(budget).toEqual({
      model: "openai/gpt-oss-120b",
      plannedRequests: 75,
      ledgerSamples: 0,
      medianTokensPerRequest: DEFAULT_TOKENS_PER_REQUEST,
      estimatedTokensSource: "default_600",
      estimatedTokens: 45_000,
      usedLast24h: 0,
      projectedTotalTokens: 45_000,
      limitTpd: GROQ_TPD_LIMIT,
      withinLimit: true,
    });
  });

  it("uses median total_tokens from ledger and counts only last 24h usage", () => {
    const nowMs = Date.parse("2026-11-28T14:00:00.000Z");
    const entries: UsageLedgerEntry[] = [
      {
        // 25h old -> excluded from 24h usage, still contributes to median request size
        ts: "2026-11-27T12:59:59.000Z",
        model: "qwen/qwen3.8-27b",
        prompt_tokens: 300,
        completion_tokens: 100,
        total_tokens: 400,
      },
      {
        ts: "2026-11-28T10:00:00.000Z",
        model: "qwen/qwen3.8-27b",
        prompt_tokens: 350,
        completion_tokens: 150,
        total_tokens: 500,
      },
      {
        ts: "2026-11-28T12:00:00.000Z",
        model: "qwen/qwen3.8-27b",
        prompt_tokens: 450,
        completion_tokens: 150,
        total_tokens: 600,
      },
    ];

    const budget = computeModelTokenBudget(entries, "qwen/qwen3.8-27b", 10, nowMs);
    expect(budget.medianTokensPerRequest).toBe(500);
    expect(budget.estimatedTokensSource).toBe("ledger_median");
    expect(budget.estimatedTokens).toBe(5_000);
    expect(budget.usedLast24h).toBe(1_100);
    expect(budget.projectedTotalTokens).toBe(6_100);
    expect(budget.withinLimit).toBe(true);
  });

  it("aggregates multiple configs sharing a model and flags when 200k TPD would be exceeded", () => {
    const nowMs = Date.parse("2026-11-28T14:00:00.000Z");
    const entries: UsageLedgerEntry[] = [
      {
        ts: "2026-11-28T11:00:00.000Z",
        model: "qwen/qwen3.8-27b",
        prompt_tokens: 100_000,
        completion_tokens: 50_000,
        total_tokens: 150_000,
      },
      {
        ts: "2026-11-28T11:05:00.000Z",
        model: "qwen/qwen3.8-27b",
        prompt_tokens: 400,
        completion_tokens: 100,
        total_tokens: 500,
      },
    ];

    // Median of [500, 150000] is 75250 -> 2 planned configs * 71 = 142 -> way over 200k
    // Better realistic test: 300 small requests in 24h totaling 150,000 tokens (500 each)
    const realisticEntries: UsageLedgerEntry[] = Array.from({ length: 300 }, (_, i) => ({
      ts: new Date(nowMs - (i + 1) * 60_000).toISOString(),
      model: "qwen/qwen3.8-27b",
      prompt_tokens: 400,
      completion_tokens: 100,
      total_tokens: 500,
    }));

    const result = evaluateGroqTokenBudgets(
      realisticEntries,
      [
        { model: "qwen/qwen3.8-27b", plannedRequests: 71 },
        { model: "qwen/qwen3.8-27b", plannedRequests: 71 },
        { model: "openai/gpt-oss-120b", plannedRequests: 75 },
      ],
      nowMs,
    );

    expect(result.ok).toBe(false);
    expect(result.models).toHaveLength(2);
    expect(result.models[0]).toMatchObject({
      model: "qwen/qwen3.8-27b",
      plannedRequests: 142,
      usedLast24h: 150_000,
      estimatedTokens: 71_000,
      projectedTotalTokens: 221_000,
      withinLimit: false,
    });
    expect(result.models[1]).toMatchObject({
      model: "openai/gpt-oss-120b",
      plannedRequests: 75,
      usedLast24h: 0,
      estimatedTokens: 45_000,
      withinLimit: true,
    });
  });

  it("round-trips estimated entries, computes median excluding estimated rows, checks <24h coverage, and parses --assume-used", () => {
    const raw = [
      JSON.stringify({
        ts: "2026-11-28T10:00:00.000Z",
        model: "openai/gpt-oss-120b",
        prompt_tokens: 300,
        completion_tokens: 100,
        total_tokens: 400,
      }),
      JSON.stringify({
        ts: "2026-11-28T10:05:00.000Z",
        model: "openai/gpt-oss-120b",
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 400,
        estimated: true,
      }),
    ].join("\n");

    const parsed = parseUsageLedger(raw);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.estimated).toBeUndefined();
    expect(parsed[1]?.estimated).toBe(true);

    expect(estimateMedianTokensForModel(parsed, "openai/gpt-oss-120b")).toEqual({
      tokens: 400,
      source: "ledger_median",
      samples: 1,
    });

    const young = getLedgerCoverageInfo(parsed, Date.parse("2026-11-28T14:00:00.000Z"));
    expect(young.isYoungerThan24h).toBe(true);
    expect(young.oldestTs).toBe("2026-11-28T10:00:00.000Z");

    const full = getLedgerCoverageInfo(parsed, Date.parse("2026-11-29T10:00:01.000Z"));
    expect(full.isYoungerThan24h).toBe(false);

    const assumed = parseAssumeUsedArgs([
      "--diagnose-ctime",
      "--assume-used",
      "openai/gpt-oss-120b=50000",
      "--assume-used=qwen/qwen3.8-27b=120000",
    ]);
    expect(assumed.get("openai/gpt-oss-120b")).toBe(50_000);
    expect(assumed.get("qwen/qwen3.8-27b")).toBe(120_000);

    const budget = computeModelTokenBudget(
      parsed,
      "openai/gpt-oss-120b",
      10,
      Date.parse("2026-11-28T14:00:00.000Z"),
      GROQ_TPD_LIMIT,
      assumed,
    );
    expect(budget.usedLast24h).toBe(50_800);
    expect(budget.assumedUsed).toBe(50_000);
    expect(budget.projectedTotalTokens).toBe(54_800);
  });

  it("counts old entries without keyAlias as groq:1 or gemini:1 and separates per-(keyAlias, model) totals", () => {
    const nowMs = Date.parse("2026-11-28T14:00:00.000Z");
    const raw = [
      // Legacy Groq entry without keyAlias -> groq:1
      JSON.stringify({
        ts: "2026-11-28T10:00:00.000Z",
        model: "qwen/qwen3.8-27b",
        prompt_tokens: 300,
        completion_tokens: 100,
        total_tokens: 400,
      }),
      // Legacy Gemini entry without keyAlias -> gemini:1
      JSON.stringify({
        ts: "2026-11-28T10:05:00.000Z",
        model: "models/gemini-3.5-flash-lite",
        prompt_tokens: 200,
        completion_tokens: 50,
        total_tokens: 250,
      }),
      // Keyed Groq alias 2
      JSON.stringify({
        ts: "2026-11-28T11:00:00.000Z",
        keyAlias: "groq:2",
        model: "qwen/qwen3.8-27b",
        prompt_tokens: 350,
        completion_tokens: 150,
        total_tokens: 500,
      }),
      // Keyed Gemini alias 2
      JSON.stringify({
        ts: "2026-11-28T11:05:00.000Z",
        keyAlias: "gemini:2",
        model: "models/gemini-3.5-flash-lite",
        prompt_tokens: 200,
        completion_tokens: 100,
        total_tokens: 300,
      }),
    ].join("\n");

    const parsed = parseUsageLedger(raw);
    expect(parsed).toHaveLength(4);
    expect(inferDefaultKeyAlias("qwen/qwen3.8-27b")).toBe("groq:1");
    expect(inferDefaultKeyAlias("models/gemini-3.5-flash-lite")).toBe("gemini:1");
    expect(resolveEntryKeyAlias(parsed[0]!)).toBe("groq:1");
    expect(resolveEntryKeyAlias(parsed[1]!)).toBe("gemini:1");
    expect(resolveEntryKeyAlias(parsed[2]!)).toBe("groq:2");
    expect(resolveEntryKeyAlias(parsed[3]!)).toBe("gemini:2");

    expect(computeUsageLast24hForAliasModel(parsed, "groq:1", "qwen/qwen3.8-27b", nowMs)).toEqual({
      usedTokens24h: 400,
      usedRequests24h: 1,
    });
    expect(computeUsageLast24hForAliasModel(parsed, "groq:2", "qwen/qwen3.8-27b", nowMs)).toEqual({
      usedTokens24h: 500,
      usedRequests24h: 1,
    });

    const groqBudgets = evaluateGroqTokenBudgets(
      parsed,
      [
        { keyAlias: "groq:1", model: "qwen/qwen3.8-27b", plannedRequests: 10 },
        { keyAlias: "groq:2", model: "qwen/qwen3.8-27b", plannedRequests: 10 },
      ],
      nowMs,
    );
    expect(groqBudgets.models).toHaveLength(2);
    expect(groqBudgets.models[0]).toMatchObject({
      keyAlias: "groq:1",
      usedLast24h: 400,
      usedRequestsLast24h: 1,
    });
    expect(groqBudgets.models[1]).toMatchObject({
      keyAlias: "groq:2",
      usedLast24h: 500,
      usedRequestsLast24h: 1,
    });
  });

  it("stops Gemini when planned requests exceed RPD minus used_24h for the alias", () => {
    const nowMs = Date.parse("2026-11-28T14:00:00.000Z");
    const entries: UsageLedgerEntry[] = Array.from({ length: 400 }, (_, i) => ({
      ts: new Date(nowMs - (i + 1) * 10_000).toISOString(),
      keyAlias: "gemini:2",
      model: "models/gemini-3.5-flash-lite",
      prompt_tokens: 200,
      completion_tokens: 50,
      total_tokens: 250,
    }));

    const okEval = evaluateGeminiBudget(entries, {
      keyAlias: "gemini:2",
      model: "models/gemini-3.5-flash-lite",
      plannedRequests: 100,
      rpdLimit: 500,
      rpmLimit: 10,
      tpmLimit: 250_000,
      nowMs,
    });
    expect(okEval.usedRequests24h).toBe(400);
    expect(okEval.remainingRpd).toBe(100);
    expect(okEval.withinRpdLimit).toBe(true);
    expect(okEval.pacingMs).toBeGreaterThan(6000);

    const stopEval = evaluateGeminiBudget(entries, {
      keyAlias: "gemini:2",
      model: "models/gemini-3.5-flash-lite",
      plannedRequests: 210,
      rpdLimit: 500,
      rpmLimit: 10,
      tpmLimit: 250_000,
      nowMs,
    });
    expect(stopEval.remainingRpd).toBe(100);
    expect(stopEval.withinRpdLimit).toBe(false);
  });

  it("computes inter-turn pacing sleep for tool turns (k = 2) and no-tool turns (k = 1)", () => {
    // Tool turn (k = 2) with 6100 ms/req interval and 1450 ms turn duration -> 2 * 6100 - 1450 = 10750 ms
    expect(computeTurnSleepMs(2, 6100, 1450)).toBe(10_750);
    // Tool turn taking longer than 2 * interval clamps to 0
    expect(computeTurnSleepMs(2, 6100, 13_000)).toBe(0);

    // No-tool turn (k = 1) with 6100 ms/req interval and 850 ms turn duration -> 6100 - 850 = 5250 ms
    expect(computeTurnSleepMs(1, 6100, 850)).toBe(5_250);
    // No-tool turn taking longer than interval clamps to 0
    expect(computeTurnSleepMs(1, 6100, 6_500)).toBe(0);
  });

  it("stops Gemini when estimated tokens per minute exceed --gemini-tpm", () => {
    const nowMs = Date.parse("2026-11-28T14:00:00.000Z");
    const entries: UsageLedgerEntry[] = [
      {
        ts: "2026-11-28T10:00:00.000Z",
        keyAlias: "gemini:2",
        model: "models/gemini-3.5-flash-lite",
        prompt_tokens: 400,
        completion_tokens: 100,
        total_tokens: 500,
      },
    ];

    // median=500 tok/req, rpm=10 -> est_tpm=5000 <= 250000 -> OK
    const okEval = evaluateGeminiBudget(entries, {
      keyAlias: "gemini:2",
      model: "models/gemini-3.5-flash-lite",
      plannedRequests: 211,
      rpdLimit: 500,
      rpmLimit: 10,
      tpmLimit: 250_000,
      nowMs,
    });
    expect(okEval.estimatedTokensPerMinute).toBe(5_000);
    expect(okEval.withinTpmLimit).toBe(true);

    // median=500 tok/req, rpm=10 -> est_tpm=5000 > 4000 -> STOP
    const tpmStop = evaluateGeminiBudget(entries, {
      keyAlias: "gemini:2",
      model: "models/gemini-3.5-flash-lite",
      plannedRequests: 211,
      rpdLimit: 500,
      rpmLimit: 10,
      tpmLimit: 4_000,
      nowMs,
    });
    expect(tpmStop.estimatedTokensPerMinute).toBe(5_000);
    expect(tpmStop.withinTpmLimit).toBe(false);
  });
});
