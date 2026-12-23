import { describe, expect, it, vi } from "vitest";
import {
  evaluateHeaderRpd,
  formatHeaderRpdLine,
  parseGroqDurationSeconds,
  parseGroqRpdHeaders,
  parseGroqTokenHeaders,
  parseRpdSourceFlag,
  probeGroqRpdHeaders,
  runHeaderRpdCheck,
  sendGroqHeaderProbe,
} from "./rpd-headers.js";
import type { UsageLedgerEntry } from "./usage-ledger.js";

function mockFetch(status: number, headers: Record<string, string>, body: unknown) {
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers }),
  );
}

const RPD_HEADERS = {
  "x-ratelimit-limit-requests": "100",
  "x-ratelimit-remaining-requests": "37",
  "x-ratelimit-reset-requests": "15h7m12s",
};

function probeOpts(fetchImpl: typeof fetch, ledger: UsageLedgerEntry[]) {
  return {
    fetchImpl,
    baseUrl: "https://groq.test/openai/v1",
    apiKey: "test-key",
    model: "qwen/qwen3.8-27b",
    keyAlias: "groq:2",
    recordLedger: (e: UsageLedgerEntry) => ledger.push(e),
    now: () => new Date("2026-12-18T10:00:00.000Z"),
  };
}

describe("T13: RPD check from the Groq headers", () => {
  it("parses --rpd-source (default ledger)", () => {
    expect(parseRpdSourceFlag(null)).toBe("ledger");
    expect(parseRpdSourceFlag("headers")).toBe("headers");
    expect(() => parseRpdSourceFlag("both")).toThrow(/expected ledger or headers/);
  });

  it("parses Groq reset durations", () => {
    expect(parseGroqDurationSeconds("14m24s")).toBe(864);
    expect(parseGroqDurationSeconds("15h7m12s")).toBe(54432);
    expect(parseGroqDurationSeconds("7.5s")).toBe(7.5);
    expect(parseGroqDurationSeconds("500ms")).toBe(0.5);
    expect(parseGroqDurationSeconds("soon")).toBeNull();
    expect(parseGroqDurationSeconds("")).toBeNull();
  });

  it("parses the 3 request headers; reset = (limit - remaining) x 864 s fits the sample", () => {
    const h = parseGroqRpdHeaders(RPD_HEADERS);
    expect(h).toEqual({ limit: 100, remaining: 37, resetRaw: "15h7m12s", resetSeconds: 54432 });
    expect((h.limit - h.remaining) * 864).toBe(h.resetSeconds);
    expect(() => parseGroqRpdHeaders({ "x-ratelimit-limit-requests": "100" })).toThrow(
      /x-ratelimit-remaining-requests/,
    );
    expect(() =>
      parseGroqRpdHeaders({ ...RPD_HEADERS, "x-ratelimit-remaining-requests": "many" }),
    ).toThrow(/no valid x-ratelimit-remaining-requests/);
  });

  it("STOP rule: STOP if planned + 10% + 1 > remaining", () => {
    expect(evaluateHeaderRpd(60, 67)).toMatchObject({ plannedWithRetries: 66, required: 67, ok: true });
    expect(evaluateHeaderRpd(60, 66)).toMatchObject({ required: 67, ok: false });
    expect(evaluateHeaderRpd(20, 23)).toMatchObject({ plannedWithRetries: 22, required: 23, ok: true });
    expect(evaluateHeaderRpd(20, 0).ok).toBe(false);
  });

  it("sends 1 small request with the selected key and model, and writes it to the ledger", async () => {
    const fetchImpl = mockFetch(200, RPD_HEADERS, {
      choices: [{ message: { content: "OK" } }],
      usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 },
    });
    const ledger: UsageLedgerEntry[] = [];
    const res = await probeGroqRpdHeaders(probeOpts(fetchImpl as unknown as typeof fetch, ledger));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://groq.test/openai/v1/chat/completions");
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer test-key");
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({ model: "qwen/qwen3.8-27b", stream: false });
    expect(res.headers.remaining).toBe(37);
    expect(ledger).toEqual([
      {
        ts: "2026-12-18T10:00:00.000Z",
        keyAlias: "groq:2",
        model: "qwen/qwen3.8-27b",
        prompt_tokens: 12,
        completion_tokens: 2,
        total_tokens: 14,
      },
    ]);
  });

  it("a 429 is written with http_status and its headers are still read", async () => {
    const fetchImpl = mockFetch(429, { ...RPD_HEADERS, "x-ratelimit-remaining-requests": "0" }, {
      error: { message: "Rate limit reached ... requests per day (RPD): Limit 100, Used 100" },
    });
    const ledger: UsageLedgerEntry[] = [];
    const result = await runHeaderRpdCheck({
      ...probeOpts(fetchImpl as unknown as typeof fetch, ledger),
      dryRun: false,
      plannedRequests: 60,
    });
    expect(result.kind).toBe("checked");
    if (result.kind === "checked") {
      expect(result.probe.status).toBe(429);
      expect(result.evaluation.ok).toBe(false);
    }
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ http_status: 429, total_tokens: 0 });
  });

  it("throws with the body when the headers are missing", async () => {
    const fetchImpl = mockFetch(500, {}, "upstream error");
    const ledger: UsageLedgerEntry[] = [];
    await expect(
      probeGroqRpdHeaders(probeOpts(fetchImpl as unknown as typeof fetch, ledger)),
    ).rejects.toThrow(/RPD header check failed \(HTTP 500\).*upstream error/);
    expect(ledger[0]).toMatchObject({ http_status: 500 });
  });

  it("dry run sends nothing and prints 'header check skipped (dry run)'", async () => {
    const fetchImpl = vi.fn();
    const ledger: UsageLedgerEntry[] = [];
    const result = await runHeaderRpdCheck({
      ...probeOpts(fetchImpl as unknown as typeof fetch, ledger),
      dryRun: true,
      plannedRequests: 60,
    });
    expect(result).toEqual({ kind: "skipped_dry_run" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(ledger).toHaveLength(0);
    const line = formatHeaderRpdLine({ usedRequests24h: 80, rpdLimit: 100, remainingRequests: 20 }, result, 60);
    expect(line).toContain("ledger: used=80/100 remaining=20");
    expect(line).toContain("header check skipped (dry run)");
  });

  it("prints the ledger values and the header values side by side", async () => {
    const fetchImpl = mockFetch(200, RPD_HEADERS, { usage: { prompt_tokens: 1, completion_tokens: 1 } });
    const result = await runHeaderRpdCheck({
      ...probeOpts(fetchImpl as unknown as typeof fetch, []),
      dryRun: false,
      plannedRequests: 20,
    });
    expect(formatHeaderRpdLine({ usedRequests24h: 80, rpdLimit: 100, remainingRequests: 20 }, result, 20)).toBe(
      "  RPD source=headers | ledger: used=80/100 remaining=20 | headers: limit=100 remaining=37 " +
        "reset=15h7m12s (54432 s) | planned=22 (20 + 10% retries) + 1 = 23 -> OK",
    );
  });
});

describe("E1: token headers and the raw header probe", () => {
  const TOKEN_HEADERS = {
    "x-ratelimit-limit-tokens": "8000",
    "x-ratelimit-remaining-tokens": "7986",
    "x-ratelimit-reset-tokens": "105ms",
  };

  it("parses the 3 token headers", () => {
    expect(parseGroqTokenHeaders(TOKEN_HEADERS)).toEqual({
      limit: 8000,
      remaining: 7986,
      resetRaw: "105ms",
      resetSeconds: 0.105,
    });
    expect(parseGroqTokenHeaders({ ...TOKEN_HEADERS, "x-ratelimit-reset-tokens": "soon" })).toMatchObject({
      resetRaw: "soon",
      resetSeconds: null,
    });
  });

  it("returns null when the token limit or the remaining value is absent or not valid", () => {
    expect(parseGroqTokenHeaders({})).toBeNull();
    expect(parseGroqTokenHeaders(RPD_HEADERS)).toBeNull();
    expect(parseGroqTokenHeaders({ "x-ratelimit-limit-tokens": "8000" })).toBeNull();
    expect(parseGroqTokenHeaders({ ...TOKEN_HEADERS, "x-ratelimit-remaining-tokens": "many" })).toBeNull();
    expect(parseGroqTokenHeaders({ ...TOKEN_HEADERS, "x-ratelimit-limit-tokens": "-1" })).toBeNull();
  });

  it("returns the raw headers with lower-case keys, the status and the body text", async () => {
    const fetchImpl = mockFetch(200, { ...RPD_HEADERS, "X-Groq-Region": "bom" }, { usage: { total_tokens: 3 } });
    const ledger: UsageLedgerEntry[] = [];
    const raw = await sendGroqHeaderProbe(probeOpts(fetchImpl as unknown as typeof fetch, ledger));
    expect(raw.status).toBe(200);
    expect(raw.rawHeaders["x-groq-region"]).toBe("bom");
    expect(raw.rawHeaders["x-ratelimit-limit-requests"]).toBe("100");
    expect(JSON.parse(raw.bodyText)).toEqual({ usage: { total_tokens: 3 } });
    expect(ledger).toHaveLength(1);
  });

  it("sends reasoning_effort none by default, a given value, or no field for null", async () => {
    const bodyOf = async (reasoningEffort?: string | null): Promise<Record<string, unknown>> => {
      const fetchImpl = mockFetch(200, RPD_HEADERS, {});
      await sendGroqHeaderProbe({
        ...probeOpts(fetchImpl as unknown as typeof fetch, []),
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      });
      return JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
    };
    expect((await bodyOf()).reasoning_effort).toBe("none");
    expect((await bodyOf("low")).reasoning_effort).toBe("low");
    expect(await bodyOf(null)).not.toHaveProperty("reasoning_effort");
  });
});
