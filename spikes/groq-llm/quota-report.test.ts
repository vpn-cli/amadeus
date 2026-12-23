import { describe, expect, it, vi } from "vitest";
import {
  collectQuotaReport,
  formatQuotaReport,
  parseQuotaModelsFlag,
  quotaProbeReasoningEffort,
  type QuotaReportRow,
} from "./quota-report.js";
import type { UsageLedgerEntry } from "./usage-ledger.js";

interface MockReply {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const QWEN_HEADERS = {
  "x-ratelimit-limit-requests": "100",
  "x-ratelimit-remaining-requests": "63",
  "x-ratelimit-reset-requests": "14m24s",
  "x-ratelimit-limit-tokens": "8000",
  "x-ratelimit-remaining-tokens": "7986",
  "x-ratelimit-reset-tokens": "105ms",
};

const OK_BODY = {
  choices: [{ message: { content: "OK" } }],
  usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 },
};

/** A fetch mock that selects the reply by the `model` of the request body. A missing model throws. */
function mockFetchByModel(replies: Readonly<Record<string, MockReply>>) {
  return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const model = (JSON.parse(String(init?.body)) as { model: string }).model;
    const reply = replies[model];
    if (reply === undefined) {
      throw new TypeError("fetch failed");
    }
    return new Response(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body), {
      status: reply.status,
      headers: reply.headers,
    });
  });
}

function reportOpts(fetchImpl: unknown, models: readonly string[], ledger: UsageLedgerEntry[]) {
  return {
    fetchImpl: fetchImpl as typeof fetch,
    baseUrl: "https://groq.test/openai/v1",
    apiKey: "test-key",
    keyAlias: "groq:1",
    models,
    recordLedger: (entry: UsageLedgerEntry) => ledger.push(entry),
    now: () => new Date("2026-12-22T10:00:00.000Z"),
  };
}

describe("E1: quota report", () => {
  it("parses --quota-models: trims, removes duplicates and rejects an absent or empty list", () => {
    expect(parseQuotaModelsFlag("qwen/qwen3.8-27b, openai/gpt-oss-120b ,qwen/qwen3.8-27b")).toEqual([
      "qwen/qwen3.8-27b",
      "openai/gpt-oss-120b",
    ]);
    expect(() => parseQuotaModelsFlag(null)).toThrow(/needs --quota-models/);
    expect(() => parseQuotaModelsFlag(" , ")).toThrow(/Invalid --quota-models value/);
  });

  it("uses reasoning_effort none only for qwen models", () => {
    expect(quotaProbeReasoningEffort("qwen/qwen3.8-27b")).toBe("none");
    expect(quotaProbeReasoningEffort("openai/gpt-oss-120b")).toBeNull();
  });

  it("sends 1 request for each model in sequence and reads the request and token limits", async () => {
    const fetchImpl = mockFetchByModel({
      "qwen/qwen3.8-27b": { status: 200, headers: QWEN_HEADERS, body: OK_BODY },
      "openai/gpt-oss-120b": {
        status: 200,
        headers: { ...QWEN_HEADERS, "x-ratelimit-limit-requests": "1000", "x-ratelimit-remaining-requests": "828" },
        body: OK_BODY,
      },
    });
    const ledger: UsageLedgerEntry[] = [];

    const rows = await collectQuotaReport(reportOpts(fetchImpl, ["qwen/qwen3.8-27b", "openai/gpt-oss-120b"], ledger));

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const bodies = fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);
    expect(bodies[0]).toMatchObject({ model: "qwen/qwen3.8-27b", reasoning_effort: "none", stream: false });
    expect(bodies[1]).toMatchObject({ model: "openai/gpt-oss-120b", stream: false });
    expect(bodies[1]).not.toHaveProperty("reasoning_effort");
    expect(rows).toEqual([
      {
        model: "qwen/qwen3.8-27b",
        status: 200,
        requests: { limit: 100, remaining: 63, resetRaw: "14m24s", resetSeconds: 864 },
        tokens: { limit: 8000, remaining: 7986, resetRaw: "105ms", resetSeconds: 0.105 },
        note: null,
      },
      {
        model: "openai/gpt-oss-120b",
        status: 200,
        requests: { limit: 1000, remaining: 828, resetRaw: "14m24s", resetSeconds: 864 },
        tokens: { limit: 8000, remaining: 7986, resetRaw: "105ms", resetSeconds: 0.105 },
        note: null,
      },
    ]);
    expect(ledger.map((entry) => [entry.keyAlias, entry.model, entry.total_tokens])).toEqual([
      ["groq:1", "qwen/qwen3.8-27b", 14],
      ["groq:1", "openai/gpt-oss-120b", 14],
    ]);
  });

  it("continues after an HTTP error and after a transport error, and gives the reason in the note", async () => {
    const fetchImpl = mockFetchByModel({
      "no/such-model": {
        status: 404,
        headers: {},
        body: { error: { message: "The model `no/such-model`\ndoes not exist", code: "model_not_found" } },
      },
      "qwen/qwen3.8-27b": {
        status: 429,
        headers: { ...QWEN_HEADERS, "x-ratelimit-remaining-requests": "0" },
        body: "Rate limit reached",
      },
    });
    const ledger: UsageLedgerEntry[] = [];

    const rows = await collectQuotaReport(
      reportOpts(fetchImpl, ["no/such-model", "offline/model", "qwen/qwen3.8-27b"], ledger),
    );

    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(rows[0]).toMatchObject({ model: "no/such-model", status: 404, requests: null, tokens: null });
    expect(rows[0]?.note).toBe("The model `no/such-model` does not exist");
    expect(rows[1]).toEqual({ model: "offline/model", status: null, requests: null, tokens: null, note: "fetch failed" });
    expect(rows[2]).toMatchObject({ model: "qwen/qwen3.8-27b", status: 429, note: "Rate limit reached" });
    expect(rows[2]?.requests?.remaining).toBe(0);
    expect(ledger.map((entry) => [entry.model, entry.http_status])).toEqual([
      ["no/such-model", 404],
      ["qwen/qwen3.8-27b", 429],
    ]);
  });

  it("cuts a long error body to 160 characters", async () => {
    const fetchImpl = mockFetchByModel({ "a/b": { status: 500, headers: {}, body: "x".repeat(400) } });

    const rows = await collectQuotaReport(reportOpts(fetchImpl, ["a/b"], []));

    expect(rows[0]?.note).toBe(`${"x".repeat(160)}...`);
  });

  it("prints a Markdown table with n/a for absent values", () => {
    const rows: QuotaReportRow[] = [
      {
        model: "qwen/qwen3.8-27b",
        status: 200,
        requests: { limit: 100, remaining: 63, resetRaw: "14m24s", resetSeconds: 864 },
        tokens: { limit: 8000, remaining: 7986, resetRaw: "105ms", resetSeconds: 0.105 },
        note: null,
      },
      { model: "no/such-model", status: 404, requests: null, tokens: null, note: "model | not found" },
      { model: "offline/model", status: null, requests: null, tokens: null, note: "fetch failed" },
    ];

    expect(formatQuotaReport(rows)).toEqual([
      "| Model | HTTP | RPD limit | RPD remaining | RPD reset | TPM limit | TPM remaining | TPM reset | Note |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      "| `qwen/qwen3.8-27b` | `200` | `100` | `63` | `14m24s` | `8000` | `7986` | `105ms` |  |",
      "| `no/such-model` | `404` | n/a | n/a | n/a | n/a | n/a | n/a | model \\| not found |",
      "| `offline/model` | n/a | n/a | n/a | n/a | n/a | n/a | n/a | fetch failed |",
    ]);
  });
});
