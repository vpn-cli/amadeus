import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeLlmAdapter, type ScriptedLlmResponse } from "../adapters/fakes/fake-llm.js";
import { AdapterError, type LlmAdapter } from "../adapters/types.js";
import { openDatabase, type DatabaseHandle } from "../db/client.js";
import { TurnRepository } from "../db/repo.js";
import { CallSummaryRepository } from "../db/summary-repo.js";
import { VirtualClock } from "../runtime/clock.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import { parsePriceTable } from "../usage/price-table.js";
import { buildCallCostReport } from "../usage/report.js";
import { ZERO_USAGE_COUNTERS } from "../usage/types.js";
import { buildSummaryRequest, SUMMARY_PROMPT_VERSION } from "./prompt.js";
import { CallSummarizer, type SummaryLog } from "./summarizer.js";
import { SUMMARY_USAGE_TURN_ID } from "./types.js";

const P1 =
  '{"intent":"Check an order","orders":[{"order_id":"1042","status":"shipped"}],"result":"The agent gave the status.","follow_up":null}';
const P1_FIELDS = {
  intent: "Check an order",
  orders: [{ order_id: "1042", status: "shipped" }],
  result: "The agent gave the status.",
  follow_up: null,
};
const USER_TEXT = "Please check order 1042 for user qx-secret-77";
const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";

interface Env {
  readonly clock: VirtualClock;
  readonly scheduler: VirtualTimerScheduler;
  readonly turns: TurnRepository;
  readonly summaries: CallSummaryRepository;
}

const handles: DatabaseHandle[] = [];

afterEach(() => {
  for (const handle of handles.splice(0)) {
    handle.close();
  }
});

/** Runs the pending promise callbacks. The summary code itself uses only virtual time. */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function makeEnv(): Env {
  const clock = new VirtualClock();
  const scheduler = new VirtualTimerScheduler(clock);
  const handle = openDatabase(":memory:");
  handles.push(handle);
  return {
    clock,
    scheduler,
    turns: new TurnRepository(handle.db),
    summaries: new CallSummaryRepository(handle.db),
  };
}

function storeCall(env: Env, id: string, userTurn: boolean): void {
  env.turns.createSession({ id, startedAt: env.clock.wallNow(), timezone: "UTC", config: {} });
  if (userTurn) {
    env.turns.flushTurn({
      sessionId: id,
      userTurn: { turnId: 1, text: USER_TEXT, createdAt: env.clock.wallNow() + 1 },
      agentTurn: {
        turnId: 1,
        text: "Order 1042 has shipped.",
        spokenText: null,
        playedMs: 800,
        interrupted: false,
        heardEstimated: false,
        createdAt: env.clock.wallNow() + 2,
      },
    });
  }
  env.turns.endSession({ sessionId: id, endedAt: env.clock.wallNow() + 3000, endReason: "user_end_call" });
}

function makeLlm(env: Env, responses: readonly ScriptedLlmResponse[], model?: string): FakeLlmAdapter {
  return new FakeLlmAdapter({
    scheduler: env.scheduler,
    responses,
    ...(model !== undefined ? { model } : {}),
  });
}

function makeSummarizer(
  env: Env,
  llm: LlmAdapter,
  extra: { readonly timeoutMs?: number; readonly log?: SummaryLog } = {},
): CallSummarizer {
  return new CallSummarizer({
    llm,
    sessions: env.turns,
    summaries: env.summaries,
    scheduler: env.scheduler,
    clock: env.clock,
    timeoutMs: extra.timeoutMs ?? 30_000,
    ...(extra.log !== undefined ? { log: extra.log } : {}),
  });
}

function summaryRows(env: Env, id: string) {
  return env.turns.getTurnUsage(id).filter((row) => row.turnId === SUMMARY_USAGE_TURN_ID);
}

/** The AbortSignal of the first stream call. */
function streamSignal(spy: { mock: { calls: unknown[][] } }): AbortSignal {
  const signal = spy.mock.calls[0]?.[2];
  if (!(signal instanceof AbortSignal)) {
    throw new Error("stream got no AbortSignal");
  }
  return signal;
}

describe("CallSummarizer: outcomes", () => {
  it("stores ok with the fields of P1, and the request is open until the reply", async () => {
    const env = makeEnv();
    storeCall(env, S1, true);
    const llm = makeLlm(env, [{ kind: "reply", text: P1, latencyMs: 10 }]);
    const summarizer = makeSummarizer(env, llm);

    summarizer.schedule(S1);
    expect(llm.recordedCalls).toHaveLength(1);
    expect(summarizer.openCount).toBe(1);
    expect(env.summaries.get(S1)).toBeNull();

    await flush();
    env.scheduler.advanceBy(10);
    await summarizer.whenIdle();

    expect(env.summaries.get(S1)).toEqual({
      sessionId: S1,
      status: "ok",
      fields: P1_FIELDS,
      reason: null,
      model: llm.model,
      promptVersion: SUMMARY_PROMPT_VERSION,
      createdAt: env.clock.wallNow(),
    });
    expect(SUMMARY_PROMPT_VERSION).toBe("summary-v1");
    expect(summarizer.openCount).toBe(0);
    expect(env.scheduler.liveCount).toBe(0);
  });

  it("sends buildSummaryRequest of the stored session with no tools", async () => {
    const env = makeEnv();
    storeCall(env, S1, true);
    const llm = makeLlm(env, [{ kind: "reply", text: P1, latencyMs: 10 }]);
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(S1);
    await flush();
    env.scheduler.advanceBy(10);
    await summarizer.whenIdle();

    const saved = env.turns.getSession(S1);
    if (saved === null) throw new Error("session not stored");
    expect(llm.recordedCalls[0]?.tools).toHaveLength(0);
    expect(llm.recordedCalls[0]?.messages).toEqual(
      buildSummaryRequest({ transcript: saved.transcript, endReason: saved.session.end_reason }).messages,
    );
  });

  it("writes one usage row with turn ID 0 and the reported tokens", async () => {
    const env = makeEnv();
    storeCall(env, S1, true);
    const llm = makeLlm(env, [{ kind: "reply", text: P1, latencyMs: 10 }]);
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(S1);
    await flush();
    env.scheduler.advanceBy(10);
    await summarizer.whenIdle();

    expect(summaryRows(env, S1)).toEqual([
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

  it("a reply that does not parse gives failed / invalid_reply, with the tokens in the usage row", async () => {
    const env = makeEnv();
    storeCall(env, S1, true);
    const llm = makeLlm(env, [{ kind: "reply", text: "Okay.", latencyMs: 10 }]);
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(S1);
    await flush();
    env.scheduler.advanceBy(10);
    await summarizer.whenIdle();

    expect(env.summaries.get(S1)).toMatchObject({ status: "failed", reason: "invalid_reply", fields: null });
    expect(summaryRows(env, S1)).toEqual([
      expect.objectContaining({ llmPromptTokens: 20, llmCompletionTokens: 10, llmRequests: 1 }),
    ]);
  });

  it("a call with no user turn is skipped / no_user_turn, and the fake LLM gets no call", () => {
    const env = makeEnv();
    storeCall(env, S1, false);
    const llm = makeLlm(env, [{ kind: "reply", text: P1, latencyMs: 10 }]);
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(S1);
    expect(summarizer.openCount).toBe(0);
    expect(llm.recordedCalls).toHaveLength(0);
    expect(env.summaries.get(S1)).toMatchObject({ status: "skipped", reason: "no_user_turn", fields: null });
    expect(summaryRows(env, S1)).toEqual([]);
  });

  it("an unknown session ID stores no row and makes no request", () => {
    const env = makeEnv();
    const llm = makeLlm(env, [{ kind: "reply", text: P1, latencyMs: 10 }]);
    const summarizer = makeSummarizer(env, llm);
    expect(() => summarizer.schedule(S2)).not.toThrow();
    expect(env.summaries.get(S2)).toBeNull();
    expect(llm.recordedCalls).toHaveLength(0);
  });

  it("the timeout aborts the signal at 1000 ms and stores failed / timeout; the late reply changes nothing", async () => {
    const env = makeEnv();
    storeCall(env, S1, true);
    const llm = makeLlm(env, [{ kind: "reply", text: P1, latencyMs: 60_000 }]);
    const spy = vi.spyOn(llm, "stream");
    const summarizer = makeSummarizer(env, llm, { timeoutMs: 1000 });
    summarizer.schedule(S1);
    await flush();

    env.scheduler.advanceBy(999);
    await flush();
    expect(env.summaries.get(S1)).toBeNull();
    expect(summarizer.openCount).toBe(1);
    expect(streamSignal(spy).aborted).toBe(false);

    env.scheduler.advanceBy(1);
    await flush();
    expect(streamSignal(spy).aborted).toBe(true);
    expect(env.summaries.get(S1)).toMatchObject({ status: "failed", reason: "timeout", fields: null });
    expect(summarizer.openCount).toBe(0);
    expect(summaryRows(env, S1)).toEqual([
      expect.objectContaining({
        llmPromptTokens: 0,
        llmCompletionTokens: 0,
        llmRequests: 1,
        llmRequestsWithoutUsage: 1,
      }),
    ]);

    const record = env.summaries.get(S1);
    const usage = env.turns.getTurnUsage(S1);
    env.scheduler.advanceBy(60_000);
    await flush();
    expect(env.summaries.get(S1)).toEqual(record);
    expect(env.turns.getTurnUsage(S1)).toEqual(usage);
  });

  it("an LLM error in the stream gives failed / llm_error with 1 request without usage", async () => {
    const env = makeEnv();
    storeCall(env, S1, true);
    const error = new AdapterError({
      stage: "llm",
      code: "llm_stream_error",
      message: "upstream failed",
      retryable: true,
      statusCode: 503,
    });
    const llm = makeLlm(env, [{ kind: "error", error, latencyMs: 10, afterFirstToken: "{" }]);
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(S1);
    await flush();
    env.scheduler.advanceBy(10);
    await summarizer.whenIdle();

    expect(env.summaries.get(S1)).toMatchObject({ status: "failed", reason: "llm_error", fields: null });
    expect(summaryRows(env, S1)).toEqual([
      expect.objectContaining({ llmRequests: 1, llmRequestsWithoutUsage: 1 }),
    ]);
    expect(llm.recordedCalls).toHaveLength(1);
  });

  it("a stream that throws synchronously gives failed / llm_error, and schedule does not throw", () => {
    const env = makeEnv();
    storeCall(env, S1, true);
    // FakeLlmAdapter calls the handler before it returns the events, so the request throws
    // an Error that is not an AdapterError, in the same synchronous step.
    const llm = new FakeLlmAdapter({
      scheduler: env.scheduler,
      model: "stub-model",
      handler: () => {
        throw new Error("no connection");
      },
    });
    const summarizer = makeSummarizer(env, llm);
    expect(() => summarizer.schedule(S1)).not.toThrow();
    expect(llm.recordedCalls).toHaveLength(1);
    expect(env.summaries.get(S1)).toMatchObject({
      status: "failed",
      reason: "llm_error",
      model: "stub-model",
    });
    expect(summarizer.openCount).toBe(0);
    expect(env.scheduler.liveCount).toBe(0);
    expect(summaryRows(env, S1)).toEqual([
      expect.objectContaining({ adapter: "fake-llm", llmRequests: 1, llmRequestsWithoutUsage: 1 }),
    ]);
  });
});

describe("CallSummarizer: same session, errors and log", () => {
  it("2 schedule calls while the job is open make 1 request; a call after the outcome changes nothing", async () => {
    const env = makeEnv();
    storeCall(env, S1, true);
    const llm = makeLlm(env, [
      { kind: "reply", text: P1, latencyMs: 10 },
      { kind: "reply", text: P1, latencyMs: 10 },
    ]);
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(S1);
    summarizer.schedule(S1);
    expect(llm.recordedCalls).toHaveLength(1);
    await flush();
    env.scheduler.advanceBy(10);
    await summarizer.whenIdle();
    const record = env.summaries.get(S1);

    env.clock.advance(5);
    summarizer.schedule(S1);
    expect(llm.recordedCalls).toHaveLength(1);
    expect(summarizer.openCount).toBe(0);
    expect(env.summaries.get(S1)).toEqual(record);
    expect(summaryRows(env, S1)).toHaveLength(1);
  });

  it("an insert that throws: schedule does not throw, log.warn gets the error, and whenIdle resolves", async () => {
    const env = makeEnv();
    storeCall(env, S1, true);
    const llm = makeLlm(env, [{ kind: "reply", text: P1, latencyMs: 10 }]);
    const warn = vi.fn<SummaryLog["warn"]>();
    const info = vi.fn<SummaryLog["info"]>();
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
      timeoutMs: 30_000,
      log: { info, warn },
    });
    expect(() => summarizer.schedule(S1)).not.toThrow();
    await flush();
    env.scheduler.advanceBy(10);
    await expect(summarizer.whenIdle()).resolves.toBeUndefined();
    expect(summarizer.openCount).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(info.mock.calls.filter((call) => call[1] === "call_summary_done")).toHaveLength(0);
    expect(summaryRows(env, S1)).toHaveLength(1);
  });

  it("a flushTurn that throws: the record is still stored and log.warn gets the error", async () => {
    const env = makeEnv();
    storeCall(env, S1, true);
    const llm = makeLlm(env, [{ kind: "reply", text: P1, latencyMs: 10 }]);
    const warn = vi.fn<SummaryLog["warn"]>();
    const summarizer = new CallSummarizer({
      llm,
      sessions: {
        getSession: (id) => env.turns.getSession(id),
        flushTurn: () => {
          throw new Error("locked");
        },
      },
      summaries: env.summaries,
      scheduler: env.scheduler,
      clock: env.clock,
      timeoutMs: 30_000,
      log: { info: () => {}, warn },
    });
    summarizer.schedule(S1);
    await flush();
    env.scheduler.advanceBy(10);
    await summarizer.whenIdle();
    expect(env.summaries.get(S1)?.status).toBe("ok");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("a getSession that throws: schedule does not throw and log.warn gets the error", () => {
    const env = makeEnv();
    const llm = makeLlm(env, []);
    const warn = vi.fn<SummaryLog["warn"]>();
    const summarizer = new CallSummarizer({
      llm,
      sessions: {
        getSession: () => {
          throw new Error("db closed");
        },
        flushTurn: () => {},
      },
      summaries: env.summaries,
      scheduler: env.scheduler,
      clock: env.clock,
      timeoutMs: 30_000,
      log: { info: () => {}, warn },
    });
    expect(() => summarizer.schedule(S1)).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(llm.recordedCalls).toHaveLength(0);
  });

  it("writes one call_summary_done line with the duration and no transcript text", async () => {
    const env = makeEnv();
    storeCall(env, S1, true);
    const llm = makeLlm(env, [{ kind: "reply", text: P1, latencyMs: 40 }]);
    const info = vi.fn<SummaryLog["info"]>();
    const summarizer = makeSummarizer(env, llm, { log: { info, warn: () => {} } });
    summarizer.schedule(S1);
    await flush();
    env.scheduler.advanceBy(40);
    await summarizer.whenIdle();

    const done = info.mock.calls.filter((call) => call[1] === "call_summary_done");
    expect(done).toHaveLength(1);
    const details = done[0]?.[0];
    expect(details).toEqual({
      sessionId: S1,
      status: "ok",
      reason: null,
      model: llm.model,
      prompt_version: "summary-v1",
      duration_ms: 40,
    });
    expect(JSON.stringify(details)).not.toContain(USER_TEXT);
    expect(JSON.stringify(details)).not.toContain("Check an order");
  });
});

describe("CallSummarizer: drain and stop", () => {
  it("drain(500) stores failed / shutdown at 500 ms and not before; later schedules make no request", async () => {
    const env = makeEnv();
    storeCall(env, S1, true);
    storeCall(env, S2, true);
    const llm = makeLlm(env, [{ kind: "reply", text: P1, latencyMs: 60_000 }]);
    const spy = vi.spyOn(llm, "stream");
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(S1);
    await flush();

    let resolved = false;
    const drained = summarizer.drain(500).then(() => {
      resolved = true;
    });
    env.scheduler.advanceBy(499);
    await flush();
    expect(resolved).toBe(false);
    expect(env.summaries.get(S1)).toBeNull();
    expect(summarizer.openCount).toBe(1);

    env.scheduler.advanceBy(1);
    await flush();
    expect(resolved).toBe(true);
    await drained;
    expect(streamSignal(spy).aborted).toBe(true);
    expect(env.summaries.get(S1)).toMatchObject({ status: "failed", reason: "shutdown" });
    expect(env.scheduler.liveCount).toBe(0);

    summarizer.schedule(S2);
    expect(env.summaries.get(S2)).toMatchObject({ status: "failed", reason: "shutdown" });
    expect(llm.recordedCalls).toHaveLength(1);
    expect(env.turns.getTurnUsage(S2)).toEqual([]);
  });

  it("a schedule call during the drain wait starts a request as usual", async () => {
    const env = makeEnv();
    storeCall(env, S1, true);
    storeCall(env, S2, true);
    const llm = makeLlm(env, [
      { kind: "reply", text: P1, latencyMs: 60_000 },
      { kind: "reply", text: P1, latencyMs: 10 },
    ]);
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(S1);
    const drained = summarizer.drain(500);
    summarizer.schedule(S2);
    expect(llm.recordedCalls).toHaveLength(2);
    await flush();
    env.scheduler.advanceBy(10);
    await flush();
    expect(env.summaries.get(S2)?.status).toBe("ok");
    env.scheduler.advanceBy(490);
    await drained;
    expect(env.summaries.get(S1)).toMatchObject({ status: "failed", reason: "shutdown" });
  });

  it("drain with no open job resolves with no time advance", async () => {
    const env = makeEnv();
    const summarizer = makeSummarizer(env, makeLlm(env, []));
    await expect(summarizer.drain(500)).resolves.toBeUndefined();
    expect(env.scheduler.liveCount).toBe(0);
  });

  it("drain(0) stores failed / shutdown before the promise is awaited", async () => {
    const env = makeEnv();
    storeCall(env, S1, true);
    const llm = makeLlm(env, [{ kind: "reply", text: P1, latencyMs: 60_000 }]);
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(S1);
    const drained = summarizer.drain(0);
    expect(env.summaries.get(S1)).toMatchObject({ status: "failed", reason: "shutdown" });
    expect(summarizer.openCount).toBe(0);
    await drained;
  });

  it.each([Number.NaN, -5, Number.POSITIVE_INFINITY])("drain(%s) counts as drain(0)", async (value) => {
    const env = makeEnv();
    storeCall(env, S1, true);
    const llm = makeLlm(env, [{ kind: "reply", text: P1, latencyMs: 60_000 }]);
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(S1);
    const drained = summarizer.drain(value);
    expect(env.summaries.get(S1)).toMatchObject({ status: "failed", reason: "shutdown" });
    await drained;
  });

  it("drain of a job that ends before the limit resolves at the outcome and leaves no timer", async () => {
    const env = makeEnv();
    storeCall(env, S1, true);
    const llm = makeLlm(env, [{ kind: "reply", text: P1, latencyMs: 10 }]);
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(S1);
    await flush();
    let resolved = false;
    void summarizer.drain(500).then(() => {
      resolved = true;
    });
    env.scheduler.advanceBy(10);
    await flush();
    expect(resolved).toBe(true);
    expect(env.summaries.get(S1)?.status).toBe("ok");
    expect(env.scheduler.liveCount).toBe(0);
  });

  it("stop() stores failed / shutdown before it returns; later time changes nothing; a second stop does nothing", async () => {
    const env = makeEnv();
    storeCall(env, S1, true);
    const llm = makeLlm(env, [{ kind: "reply", text: P1, latencyMs: 60_000 }]);
    const spy = vi.spyOn(llm, "stream");
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(S1);
    await flush();

    summarizer.stop();
    expect(streamSignal(spy).aborted).toBe(true);
    const record = env.summaries.get(S1);
    expect(record).toMatchObject({ status: "failed", reason: "shutdown" });
    expect(summarizer.openCount).toBe(0);
    const usage = env.turns.getTurnUsage(S1);

    env.scheduler.advanceBy(60_000);
    await flush();
    expect(env.summaries.get(S1)).toEqual(record);
    expect(env.turns.getTurnUsage(S1)).toEqual(usage);
    expect(() => summarizer.stop()).not.toThrow();
    expect(env.turns.getTurnUsage(S1)).toEqual(usage);
  });
});

describe("CallSummarizer: the cost of the call includes the summary", () => {
  const SOURCE = "https://localhost/test-prices";

  function seedCallUsage(env: Env, id: string): void {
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

  function priceEntry(model: string, inputPrice: number, outputPrice: number) {
    return {
      stage: "llm",
      provider: "test",
      model,
      adapter: "fake-llm",
      unit: "usd_per_million_tokens",
      inputPrice,
      outputPrice,
      sourceUrl: SOURCE,
      checkedOn: "2026-12-24",
    };
  }

  async function runSummary(env: Env, id: string, model: string): Promise<void> {
    const llm = makeLlm(env, [{ kind: "reply", text: P1, latencyMs: 10 }], model);
    const summarizer = makeSummarizer(env, llm);
    summarizer.schedule(id);
    await flush();
    env.scheduler.advanceBy(10);
    await summarizer.whenIdle();
  }

  it("2 models: totals 85 / 42 / 4, 2 llm lines and 0.000229 USD", async () => {
    const env = makeEnv();
    storeCall(env, S1, true);
    seedCallUsage(env, S1);
    await runSummary(env, S1, "fake-summary");
    const table = parsePriceTable({
      version: 1,
      currency: "USD",
      entries: [priceEntry("fake-qwen", 1, 2), priceEntry("fake-summary", 3, 4)],
    });
    const report = buildCallCostReport(env.turns, S1, table);
    if (report === null) throw new Error("no report");
    expect(report.usageTotals).toMatchObject({
      llmPromptTokens: 85,
      llmCompletionTokens: 42,
      llmRequests: 4,
    });
    expect(report.cost.lines.filter((line) => line.stage === "llm")).toHaveLength(2);
    expect(report.cost.totalUsd).toBeCloseTo(0.000229, 9);
  });

  it("same model: 1 llm line with 85 / 42 / 4 and 0.000169 USD", async () => {
    const env = makeEnv();
    storeCall(env, S1, true);
    seedCallUsage(env, S1);
    await runSummary(env, S1, "fake-qwen");
    const table = parsePriceTable({ version: 1, currency: "USD", entries: [priceEntry("fake-qwen", 1, 2)] });
    const report = buildCallCostReport(env.turns, S1, table);
    if (report === null) throw new Error("no report");
    const lines = report.cost.lines.filter((line) => line.stage === "llm");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ llmPromptTokens: 85, llmCompletionTokens: 42, llmRequests: 4 });
    expect(report.cost.totalUsd).toBeCloseTo(0.000169, 9);
  });
});
