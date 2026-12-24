import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeLlmAdapter, type ScriptedLlmResponse } from "../adapters/fakes/fake-llm.js";
import { AdapterError, type LlmAdapter } from "../adapters/types.js";
import { openDatabase, type DatabaseHandle } from "../db/client.js";
import { TurnRepository } from "../db/repo.js";
import { CallSummaryRepository } from "../db/summary-repo.js";
import type { DrainResult } from "../lifecycle/drain.js";
import { VirtualClock } from "../runtime/clock.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import { parsePriceTable } from "../usage/price-table.js";
import { buildCallCostReport } from "../usage/report.js";
import { ZERO_USAGE_COUNTERS } from "../usage/types.js";
import { buildSummaryRequest } from "./prompt.js";
import { withSummaryDrain } from "./shutdown-drain.js";
import { CallSummarizer, type SummaryLog } from "./summarizer.js";

const P1 =
  '{"intent":"Check an order","orders":[{"order_id":"1042","status":"shipped"}],"result":"The agent gave the status.","follow_up":null}';
const P1_FIELDS = {
  intent: "Check an order",
  orders: [{ order_id: "1042", status: "shipped" }],
  result: "The agent gave the status.",
  follow_up: null,
};
const USER_TEXT = "Where is my parcel zq-user-17";
const ID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const UNKNOWN_ID = "99999999-9999-4999-8999-999999999999";

/** Lets each pending promise callback and async step run. Real macrotasks; the summary code uses only virtual time. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

interface Env {
  readonly clock: VirtualClock;
  readonly scheduler: VirtualTimerScheduler;
  readonly handle: DatabaseHandle;
  readonly turns: TurnRepository;
  readonly summaries: CallSummaryRepository;
}

const handles: DatabaseHandle[] = [];

afterEach(() => {
  for (const handle of handles.splice(0)) {
    handle.close();
  }
});

function makeEnv(): Env {
  const clock = new VirtualClock();
  const scheduler = new VirtualTimerScheduler(clock);
  const handle = openDatabase(":memory:");
  handles.push(handle);
  return {
    clock,
    scheduler,
    handle,
    turns: new TurnRepository(handle.db),
    summaries: new CallSummaryRepository(handle.db),
  };
}

/** A stored call. With withUserTurn, turn 1 has a user item and an agent item. */
function addCall(env: Env, id: string, withUserTurn: boolean): void {
  env.turns.createSession({
    id,
    startedAt: env.clock.wallNow(),
    timezone: "UTC",
    config: {},
  });
  if (withUserTurn) {
    env.turns.flushTurn({
      sessionId: id,
      userTurn: { turnId: 1, text: USER_TEXT, createdAt: env.clock.wallNow() + 1 },
      agentTurn: {
        turnId: 1,
        text: "Your order 1042 has shipped.",
        spokenText: null,
        playedMs: 1000,
        interrupted: false,
        heardEstimated: false,
        createdAt: env.clock.wallNow() + 2,
      },
    });
  }
  env.turns.endSession({
    sessionId: id,
    endedAt: env.clock.wallNow() + 5000,
    endReason: "user_end_call",
  });
}

function fakeLlm(env: Env, responses: readonly ScriptedLlmResponse[], model?: string): FakeLlmAdapter {
  return new FakeLlmAdapter({
    scheduler: env.scheduler,
    responses,
    ...(model !== undefined ? { model } : {}),
  });
}

function makeSummarizer(
  env: Env,
  llm: LlmAdapter,
  options: { readonly timeoutMs?: number; readonly log?: SummaryLog } = {},
): CallSummarizer {
  return new CallSummarizer({
    llm,
    sessions: env.turns,
    summaries: env.summaries,
    scheduler: env.scheduler,
    clock: env.clock,
    timeoutMs: options.timeoutMs ?? 60_000,
    ...(options.log !== undefined ? { log: options.log } : {}),
  });
}

function summaryUsage(env: Env, id: string) {
  return env.turns.getTurnUsage(id).filter((row) => row.turnId === 0);
}

function signalOf(spy: { mock: { calls: unknown[][] } }, index = 0): AbortSignal {
  const signal = spy.mock.calls[index]?.[2];
  if (!(signal instanceof AbortSignal)) {
    throw new Error("stream got no AbortSignal as its third argument");
  }
  return signal;
}

describe("verify S3: CallSummarizer outcomes", () => {
  it("ok: one request, then the record ok with the fields of P1", async () => {
    const env = makeEnv();
    addCall(env, ID_A, true);
    const llm = fakeLlm(env, [{ kind: "reply", text: P1, latencyMs: 10 }]);
    const spy = vi.spyOn(llm, "stream");
    const summarizer = makeSummarizer(env, llm);

    summarizer.schedule(ID_A);
    expect(llm.recordedCalls.length).toBe(1);
    expect(summarizer.openCount).toBe(1);
    expect(env.summaries.get(ID_A)).toBeNull();

    await settle();
    env.scheduler.advanceBy(10);
    await summarizer.whenIdle();
    await settle();

    expect(env.summaries.get(ID_A)).toEqual({
      sessionId: ID_A,
      status: "ok",
      fields: P1_FIELDS,
      reason: null,
      model: llm.model,
      promptVersion: "summary-v1",
      createdAt: env.clock.wallNow(),
    });
    expect(summarizer.openCount).toBe(0);
    expect(signalOf(spy).aborted).toBe(false);
  });

  it("ok: the request is buildSummaryRequest of the stored session, with no tools", async () => {
    const env = makeEnv();
    addCall(env, ID_A, true);
    const llm = fakeLlm(env, [{ kind: "reply", text: P1, latencyMs: 10 }]);
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(ID_A);
    await settle();
    env.scheduler.advanceBy(10);
    await summarizer.whenIdle();

    const saved = env.turns.getSession(ID_A);
    expect(saved).not.toBeNull();
    if (saved === null) return;
    const call = llm.recordedCalls[0];
    expect(call?.tools).toHaveLength(0);
    expect(call?.messages).toEqual(
      buildSummaryRequest({ transcript: saved.transcript, endReason: saved.session.end_reason }).messages,
    );
    expect(JSON.stringify(call?.messages)).toContain(USER_TEXT);
  });

  it("ok: one usage row with turnId 0 and the tokens of the reply", async () => {
    const env = makeEnv();
    addCall(env, ID_A, true);
    const llm = fakeLlm(env, [{ kind: "reply", text: P1, latencyMs: 10 }]);
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(ID_A);
    await settle();
    env.scheduler.advanceBy(10);
    await summarizer.whenIdle();

    expect(summaryUsage(env, ID_A)).toEqual([
      {
        turnId: 0,
        stage: "llm",
        adapter: "fake-llm",
        model: llm.model,
        sttAudioMs: 0,
        llmPromptTokens: 20,
        llmCompletionTokens: 10,
        llmRequests: 1,
        llmRequestsWithoutUsage: 0,
        ttsChars: 0,
      },
    ]);
  });

  it("invalid reply: Okay. gives failed / invalid_reply, and the usage row has the tokens", async () => {
    const env = makeEnv();
    addCall(env, ID_A, true);
    const llm = fakeLlm(env, [{ kind: "reply", text: "Okay.", latencyMs: 10 }]);
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(ID_A);
    await settle();
    env.scheduler.advanceBy(10);
    await summarizer.whenIdle();

    expect(env.summaries.get(ID_A)).toMatchObject({
      status: "failed",
      reason: "invalid_reply",
      fields: null,
    });
    expect(summaryUsage(env, ID_A)).toEqual([
      expect.objectContaining({
        llmPromptTokens: 20,
        llmCompletionTokens: 10,
        llmRequests: 1,
        llmRequestsWithoutUsage: 0,
      }),
    ]);
    expect(llm.recordedCalls.length).toBe(1);
  });

  it("no user turn: skipped / no_user_turn, no request and no usage row", () => {
    const env = makeEnv();
    addCall(env, ID_A, false);
    const llm = fakeLlm(env, [{ kind: "reply", text: P1, latencyMs: 10 }]);
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(ID_A);
    expect(summarizer.openCount).toBe(0);
    expect(llm.recordedCalls.length).toBe(0);
    expect(env.summaries.get(ID_A)).toMatchObject({
      status: "skipped",
      reason: "no_user_turn",
      fields: null,
      model: llm.model,
      promptVersion: "summary-v1",
    });
    expect(summaryUsage(env, ID_A)).toEqual([]);
  });

  it("unknown session ID: no throw, no row, no request", () => {
    const env = makeEnv();
    const llm = fakeLlm(env, [{ kind: "reply", text: P1, latencyMs: 10 }]);
    const summarizer = makeSummarizer(env, llm);
    expect(() => summarizer.schedule(UNKNOWN_ID)).not.toThrow();
    expect(env.summaries.get(UNKNOWN_ID)).toBeNull();
    expect(llm.recordedCalls.length).toBe(0);
    expect(summarizer.openCount).toBe(0);
  });

  it("timeout: the signal aborts at 1000 ms and the record is failed / timeout; a late reply changes nothing", async () => {
    const env = makeEnv();
    addCall(env, ID_A, true);
    const llm = fakeLlm(env, [{ kind: "reply", text: P1, latencyMs: 60_000 }]);
    const spy = vi.spyOn(llm, "stream");
    const summarizer = makeSummarizer(env, llm, { timeoutMs: 1000 });
    summarizer.schedule(ID_A);
    await settle();

    env.scheduler.advanceBy(999);
    await settle();
    expect(env.summaries.get(ID_A)).toBeNull();
    expect(summarizer.openCount).toBe(1);
    expect(signalOf(spy).aborted).toBe(false);

    env.scheduler.advanceBy(1);
    await settle();
    expect(env.summaries.get(ID_A)).toMatchObject({ status: "failed", reason: "timeout", fields: null });
    expect(summarizer.openCount).toBe(0);
    expect(signalOf(spy).aborted).toBe(true);
    expect(summaryUsage(env, ID_A)).toEqual([
      expect.objectContaining({
        llmPromptTokens: 0,
        llmCompletionTokens: 0,
        llmRequests: 1,
        llmRequestsWithoutUsage: 1,
      }),
    ]);

    const record = env.summaries.get(ID_A);
    const usage = env.turns.getTurnUsage(ID_A);
    env.scheduler.advanceBy(60_000);
    await settle();
    expect(env.summaries.get(ID_A)).toEqual(record);
    expect(env.turns.getTurnUsage(ID_A)).toEqual(usage);
    expect(llm.recordedCalls.length).toBe(1);
  });

  it("LLM error in the stream: failed / llm_error with a usage row of 1 request with no usage", async () => {
    const env = makeEnv();
    addCall(env, ID_A, true);
    const error = new AdapterError({
      stage: "llm",
      code: "llm_rate_limit",
      message: "rate limit",
      retryable: false,
      statusCode: 429,
    });
    const llm = fakeLlm(env, [{ kind: "error", error, latencyMs: 10 }]);
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(ID_A);
    await settle();
    env.scheduler.advanceBy(10);
    await summarizer.whenIdle();
    await settle();

    expect(env.summaries.get(ID_A)).toMatchObject({ status: "failed", reason: "llm_error", fields: null });
    expect(summaryUsage(env, ID_A)).toEqual([
      expect.objectContaining({ llmRequests: 1, llmRequestsWithoutUsage: 1 }),
    ]);
    env.scheduler.advanceBy(10_000);
    await settle();
    expect(llm.recordedCalls.length).toBe(1);
  });

  it("LLM error: a stream that throws synchronously gives failed / llm_error, and schedule does not throw", async () => {
    const env = makeEnv();
    addCall(env, ID_A, true);
    const error = new AdapterError({
      stage: "llm",
      code: "llm_auth_error",
      message: "bad key",
      retryable: false,
      statusCode: 401,
    });
    const llm = fakeLlm(env, [{ kind: "error", error, throwSync: true }]);
    const summarizer = makeSummarizer(env, llm);
    expect(() => summarizer.schedule(ID_A)).not.toThrow();
    await settle();
    expect(env.summaries.get(ID_A)).toMatchObject({ status: "failed", reason: "llm_error", fields: null });
    expect(summarizer.openCount).toBe(0);
    await summarizer.whenIdle();
  });

  it("same session 2 times: 1 request; a call after the outcome changes nothing", async () => {
    const env = makeEnv();
    addCall(env, ID_A, true);
    const llm = fakeLlm(env, [
      { kind: "reply", text: P1, latencyMs: 10 },
      { kind: "reply", text: "Okay.", latencyMs: 10 },
    ]);
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(ID_A);
    summarizer.schedule(ID_A);
    expect(llm.recordedCalls.length).toBe(1);
    await settle();
    env.scheduler.advanceBy(10);
    await summarizer.whenIdle();
    const record = env.summaries.get(ID_A);
    expect(record?.status).toBe("ok");

    summarizer.schedule(ID_A);
    await settle();
    env.scheduler.advanceBy(10);
    await settle();
    expect(llm.recordedCalls.length).toBe(1);
    expect(env.summaries.get(ID_A)).toEqual(record);
    expect(summaryUsage(env, ID_A)).toHaveLength(1);
    expect(summaryUsage(env, ID_A)[0]?.llmRequests).toBe(1);
  });

  it("DB error: an insert that throws does not make schedule throw, and whenIdle resolves", async () => {
    const env = makeEnv();
    addCall(env, ID_A, true);
    const llm = fakeLlm(env, [{ kind: "reply", text: P1, latencyMs: 10 }]);
    const summarizer = new CallSummarizer({
      llm,
      sessions: env.turns,
      summaries: {
        insert: () => {
          throw new Error("disk full");
        },
        get: () => null,
      },
      scheduler: env.scheduler,
      clock: env.clock,
      timeoutMs: 60_000,
      log: { info: () => {}, warn: () => {} },
    });
    expect(() => summarizer.schedule(ID_A)).not.toThrow();
    await settle();
    env.scheduler.advanceBy(10);
    await summarizer.whenIdle();
    await settle();
    expect(summarizer.openCount).toBe(0);
  });

  it("log: one call_summary_done line with the 6 keys and no transcript text", async () => {
    const env = makeEnv();
    addCall(env, ID_A, true);
    const llm = fakeLlm(env, [{ kind: "reply", text: P1, latencyMs: 10 }]);
    const info = vi.fn<SummaryLog["info"]>();
    const warn = vi.fn<SummaryLog["warn"]>();
    const summarizer = makeSummarizer(env, llm, { log: { info, warn } });
    summarizer.schedule(ID_A);
    await settle();
    env.scheduler.advanceBy(10);
    await summarizer.whenIdle();

    const done = info.mock.calls.filter((call) => call[1] === "call_summary_done");
    expect(done).toHaveLength(1);
    const details = done[0]?.[0] ?? {};
    for (const key of ["sessionId", "status", "reason", "model", "prompt_version", "duration_ms"]) {
      expect(details).toHaveProperty(key);
    }
    expect(details.sessionId).toBe(ID_A);
    expect(details.status).toBe("ok");
    expect(JSON.stringify(details)).not.toContain(USER_TEXT);
  });
});

describe("verify S3: CallSummarizer drain and stop", () => {
  it("drain(500): no outcome at 499 ms; at 500 ms the promise resolves with failed / shutdown; later schedules store failed / shutdown", async () => {
    const env = makeEnv();
    addCall(env, ID_A, true);
    addCall(env, ID_B, true);
    const llm = fakeLlm(env, [
      { kind: "reply", text: P1, latencyMs: 60_000 },
      { kind: "reply", text: P1, latencyMs: 10 },
    ]);
    const spy = vi.spyOn(llm, "stream");
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(ID_A);
    await settle();

    let resolved = false;
    const drained = summarizer.drain(500).then(() => {
      resolved = true;
    });
    await settle();
    env.scheduler.advanceBy(499);
    await settle();
    expect(resolved).toBe(false);
    expect(env.summaries.get(ID_A)).toBeNull();
    expect(summarizer.openCount).toBe(1);
    expect(signalOf(spy).aborted).toBe(false);

    env.scheduler.advanceBy(1);
    await settle();
    expect(resolved).toBe(true);
    await drained;
    expect(env.summaries.get(ID_A)).toMatchObject({ status: "failed", reason: "shutdown", fields: null });
    expect(signalOf(spy).aborted).toBe(true);
    expect(summarizer.openCount).toBe(0);

    summarizer.schedule(ID_B);
    await settle();
    expect(env.summaries.get(ID_B)).toMatchObject({ status: "failed", reason: "shutdown", fields: null });
    expect(llm.recordedCalls.length).toBe(1);
    expect(env.turns.getTurnUsage(ID_B)).toEqual([]);
  });

  it("drain with no open job resolves with no time advance", async () => {
    const env = makeEnv();
    const llm = fakeLlm(env, []);
    const summarizer = makeSummarizer(env, llm);
    let resolved = false;
    void summarizer.drain(500).then(() => {
      resolved = true;
    });
    await settle();
    expect(resolved).toBe(true);
  });

  it("drain(0) with an open job stores failed / shutdown before the test awaits the promise", async () => {
    const env = makeEnv();
    addCall(env, ID_A, true);
    const llm = fakeLlm(env, [{ kind: "reply", text: P1, latencyMs: 60_000 }]);
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(ID_A);
    await settle();
    const drained = summarizer.drain(0);
    expect(env.summaries.get(ID_A)).toMatchObject({ status: "failed", reason: "shutdown" });
    expect(summarizer.openCount).toBe(0);
    await drained;
  });

  it("drain of a job that ends before the limit: resolves at the outcome, the record is ok, no timer stays", async () => {
    const env = makeEnv();
    addCall(env, ID_A, true);
    const llm = fakeLlm(env, [{ kind: "reply", text: P1, latencyMs: 10 }]);
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(ID_A);
    await settle();
    let resolved = false;
    void summarizer.drain(500).then(() => {
      resolved = true;
    });
    await settle();
    env.scheduler.advanceBy(10);
    await settle();
    expect(resolved).toBe(true);
    expect(env.summaries.get(ID_A)?.status).toBe("ok");
    expect(env.scheduler.liveCount).toBe(0);
  });

  it("stop(): the open job is failed / shutdown when stop returns; later time changes nothing; a second stop does not throw", async () => {
    const env = makeEnv();
    addCall(env, ID_A, true);
    const llm = fakeLlm(env, [{ kind: "reply", text: P1, latencyMs: 60_000 }]);
    const spy = vi.spyOn(llm, "stream");
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(ID_A);
    await settle();

    summarizer.stop();
    const record = env.summaries.get(ID_A);
    expect(record).toMatchObject({ status: "failed", reason: "shutdown", fields: null });
    expect(summarizer.openCount).toBe(0);
    expect(signalOf(spy).aborted).toBe(true);
    const usage = env.turns.getTurnUsage(ID_A);

    env.scheduler.advanceBy(60_000);
    await settle();
    expect(env.summaries.get(ID_A)).toEqual(record);
    expect(env.turns.getTurnUsage(ID_A)).toEqual(usage);
    expect(() => summarizer.stop()).not.toThrow();
  });
});

describe("verify S3: withSummaryDrain with a CallSummarizer (shutdown, no open call)", () => {
  const IDLE: DrainResult = { outcome: "idle", waitedMs: 0, closedByServer: 0, terminated: 0, unclosed: 0 };

  it("drain limit 1500 ms: the signal is not aborted at 1499 ms, aborts at 1500 ms, and the row is failed before drain resolves", async () => {
    const env = makeEnv();
    addCall(env, ID_A, true);
    const llm = fakeLlm(env, [{ kind: "reply", text: P1, latencyMs: 60_000 }]);
    const spy = vi.spyOn(llm, "stream");
    const summarizer = makeSummarizer(env, llm, { timeoutMs: 8000 });
    summarizer.schedule(ID_A);
    await settle();
    const drainer = withSummaryDrain({
      inner: { drain: async () => IDLE, forceNow: () => {} },
      summarizer,
      clock: env.clock,
    });
    let result: DrainResult | null = null;
    void drainer.drain(1500).then((value) => {
      result = value;
    });
    await settle();
    env.scheduler.advanceBy(1499);
    await settle();
    expect(signalOf(spy).aborted).toBe(false);
    expect(result).toBeNull();
    env.scheduler.advanceBy(1);
    await settle();
    expect(signalOf(spy).aborted).toBe(true);
    expect(result).toBe(IDLE);
    expect(env.summaries.get(ID_A)).toMatchObject({ status: "failed", reason: "shutdown" });
  });

  it("drain limit 6000 ms and a reply at 1500 ms: the signal does not abort and the row is ok", async () => {
    const env = makeEnv();
    addCall(env, ID_A, true);
    const llm = fakeLlm(env, [{ kind: "reply", text: P1, latencyMs: 1500 }]);
    const spy = vi.spyOn(llm, "stream");
    const summarizer = makeSummarizer(env, llm, { timeoutMs: 8000 });
    summarizer.schedule(ID_A);
    await settle();
    const drainer = withSummaryDrain({
      inner: { drain: async () => IDLE, forceNow: () => {} },
      summarizer,
      clock: env.clock,
    });
    let result: DrainResult | null = null;
    void drainer.drain(6000).then((value) => {
      result = value;
    });
    await settle();
    env.scheduler.advanceBy(1500);
    await settle();
    expect(result).toBe(IDLE);
    expect(signalOf(spy).aborted).toBe(false);
    expect(env.summaries.get(ID_A)?.status).toBe("ok");
  });
});

describe("verify S3: the cost of the call includes the summary", () => {
  const SOURCE = "https://localhost/prices";

  function seedTurnUsage(env: Env, id: string): void {
    env.turns.flushTurn({
      sessionId: id,
      usage: [
        {
          ...ZERO_USAGE_COUNTERS,
          turnId: 1,
          stage: "llm",
          adapter: "fake-llm",
          model: "fake-qwen",
          llmPromptTokens: 65,
          llmCompletionTokens: 32,
          llmRequests: 3,
        },
      ],
    });
  }

  async function summarize(env: Env, id: string, model: string): Promise<void> {
    const llm = fakeLlm(env, [{ kind: "reply", text: P1, latencyMs: 10 }], model);
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(id);
    await settle();
    env.scheduler.advanceBy(10);
    await summarizer.whenIdle();
    expect(env.summaries.get(id)?.status).toBe("ok");
  }

  it("2 models: the totals add the summary, there are 2 llm lines, and the total is 0.000229 USD", async () => {
    const env = makeEnv();
    addCall(env, ID_A, true);
    seedTurnUsage(env, ID_A);
    await summarize(env, ID_A, "fake-summary");
    const table = parsePriceTable({
      version: 1,
      currency: "USD",
      entries: [
        { stage: "llm", provider: "test", model: "fake-qwen", adapter: "fake-llm", unit: "usd_per_million_tokens", inputPrice: 1, outputPrice: 2, sourceUrl: SOURCE, checkedOn: "2026-12-24" },
        { stage: "llm", provider: "test", model: "fake-summary", adapter: "fake-llm", unit: "usd_per_million_tokens", inputPrice: 3, outputPrice: 4, sourceUrl: SOURCE, checkedOn: "2026-12-24" },
      ],
    });
    const report = buildCallCostReport(env.turns, ID_A, table);
    expect(report).not.toBeNull();
    if (report === null) return;
    expect(report.usageTotals.llmPromptTokens).toBe(85);
    expect(report.usageTotals.llmCompletionTokens).toBe(42);
    expect(report.usageTotals.llmRequests).toBe(4);
    expect(report.cost.lines.filter((line) => line.stage === "llm")).toHaveLength(2);
    expect(report.cost.totalUsd).toBeCloseTo(0.000229, 9);
  });

  it("same model: 1 llm line with 85, 42 and 4, and the total is 0.000169 USD", async () => {
    const env = makeEnv();
    addCall(env, ID_A, true);
    seedTurnUsage(env, ID_A);
    await summarize(env, ID_A, "fake-qwen");
    const table = parsePriceTable({
      version: 1,
      currency: "USD",
      entries: [
        { stage: "llm", provider: "test", model: "fake-qwen", adapter: "fake-llm", unit: "usd_per_million_tokens", inputPrice: 1, outputPrice: 2, sourceUrl: SOURCE, checkedOn: "2026-12-24" },
      ],
    });
    const report = buildCallCostReport(env.turns, ID_A, table);
    expect(report).not.toBeNull();
    if (report === null) return;
    const lines = report.cost.lines.filter((line) => line.stage === "llm");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ llmPromptTokens: 85, llmCompletionTokens: 42, llmRequests: 4 });
    expect(report.cost.totalUsd).toBeCloseTo(0.000169, 9);
  });
});
