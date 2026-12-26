import type { FastifyBaseLogger } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type DatabaseHandle } from "../db/client.js";
import { TurnRepository } from "../db/repo.js";
import { DbTurnStore, buildSessionConfigSnapshot } from "../db/turn-store.js";
import {
  TracingTurnStore,
  type CallTraceSink,
} from "../metrics/tracing-turn-store.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import { SystemClock } from "../runtime/clock.js";
import {
  InMemoryTurnStore,
  type StoredTurnMetrics,
} from "../runtime/turn-store.js";
import { DEFAULT_SESSION_CONFIG } from "../session/config.js";
import { ZERO_USAGE_COUNTERS, type TurnUsageRow } from "./types.js";

// Locked verifier test (run 20261223-2357-cost, subtask S3). Do not edit.

const SESSION_ID = "88888888-8888-4888-8888-888888888888";

function createTestLogger() {
  const errorLogs: Array<{ obj: unknown; msg?: string | undefined }> = [];
  const noop = () => {};
  const logger = {
    level: "debug",
    debug: noop,
    error: (obj: unknown, msg?: string) => {
      errorLogs.push({ obj, msg });
    },
    info: noop,
    warn: noop,
    fatal: noop,
    trace: noop,
    silent: noop,
    child: () => logger,
  } as unknown as FastifyBaseLogger;
  return { logger, errorLogs };
}

function metricsFor(turnId: number): StoredTurnMetrics {
  return {
    turn_id: turnId,
    t0_seq: 5,
    vad_end_ms: 576,
    stt_final_ms: 40,
    llm_first_token_ms: 20,
    first_sentence_ms: 10,
    tool_ms: null,
    first_sentence_start_ms: null,
    tool_start_ms: null,
    ack_audio_ms: null,
    tts_first_audio_ms: 30,
    total_ms: 676,
    total_client_ms: null,
    client_latency_source: null,
    detect_to_stop_ms: null,
    llm_provider: "fake",
    outcome: "ok",
    interrupted: false,
  };
}

function usageRow(
  key: Pick<TurnUsageRow, "turnId" | "stage" | "adapter" | "model">,
  counters: Partial<Omit<TurnUsageRow, "turnId" | "stage" | "adapter" | "model">> = {},
): TurnUsageRow {
  return { ...key, ...ZERO_USAGE_COUNTERS, ...counters };
}

const STT1 = { turnId: 1, stage: "stt", adapter: "fake-stt", model: "" } as const;
const LLM1 = { turnId: 1, stage: "llm", adapter: "fake-llm", model: "fake-qwen" } as const;
const TTS1 = { turnId: 1, stage: "tts", adapter: "fake-tts", model: "" } as const;
const TTS2 = { turnId: 2, stage: "tts", adapter: "fake-tts", model: "" } as const;

class NullSink implements CallTraceSink {
  startCall(): void {}
  recordToolCall(): void {}
  recordTurn(): void {}
  recordError(): void {}
  endCall(): void {}
}

describe("turn store usage", () => {
  const handles: DatabaseHandle[] = [];

  afterEach(() => {
    for (const handle of handles.splice(0)) {
      handle.close();
    }
  });

  function setup() {
    const handle = openDatabase(":memory:");
    handles.push(handle);
    const repo = new TurnRepository(handle.db);
    const { logger, errorLogs } = createTestLogger();
    const store = new DbTurnStore({
      sessionId: SESSION_ID,
      repository: repo,
      sessionConfig: buildSessionConfigSnapshot({
        mode: "agent",
        config: DEFAULT_SESSION_CONFIG,
      }),
      logger,
      clock: new SystemClock(),
    });
    return { repo, store, errorLogs };
  }

  it("InMemoryTurnStore adds usage deltas by turn, stage, adapter and model", () => {
    const store = new InMemoryTurnStore();
    expect(store.usage).toEqual([]);

    store.addUsage({ ...TTS1, ttsChars: 6 });
    store.addUsage({ ...STT1, sttAudioMs: 20 });
    store.addUsage({ ...STT1, sttAudioMs: 20 });
    store.addUsage({ ...LLM1, llmPromptTokens: 20, llmCompletionTokens: 10 });
    store.addUsage({ ...LLM1, llmRequests: 1, llmRequestsWithoutUsage: 0 });
    store.addUsage({ ...LLM1, model: "other-model", llmRequests: 1, llmRequestsWithoutUsage: 1 });
    store.addUsage({ ...TTS1, ttsChars: 25 });

    expect(store.usage).toEqual([
      usageRow(STT1, { sttAudioMs: 40 }),
      usageRow(LLM1, { llmPromptTokens: 20, llmCompletionTokens: 10, llmRequests: 1 }),
      usageRow({ ...LLM1, model: "other-model" }, { llmRequests: 1, llmRequestsWithoutUsage: 1 }),
      usageRow(TTS1, { ttsChars: 31 }),
    ]);

    // Rows are never removed: a turn flush and the session end keep the totals.
    store.flushTurnMetrics(metricsFor(1));
    store.persistSessionEnd("user_end_call", 2000);
    expect(store.usage).toHaveLength(4);
  });

  it("DbTurnStore writes no usage row before the turn flush", () => {
    const { repo, store } = setup();
    store.createSession({ timezone: "UTC", startedAt: 1000 });
    store.addUsage({ ...STT1, sttAudioMs: 100 });

    expect(repo.getTurnUsage(SESSION_ID)).toEqual([]);
    expect(store.usage).toEqual([usageRow(STT1, { sttAudioMs: 100 })]);
  });

  it("DbTurnStore writes the usage of a turn in the turn flush", () => {
    const { repo, store, errorLogs } = setup();
    store.createSession({ timezone: "UTC", startedAt: 1000 });
    store.addUsage({ ...STT1, sttAudioMs: 100 });
    store.addUsage({ ...LLM1, llmPromptTokens: 20, llmCompletionTokens: 10, llmRequests: 1 });
    store.addUsage({ ...TTS1, ttsChars: 31 });
    store.addUsage({ ...TTS2, ttsChars: 7 });

    store.flushTurnMetrics(metricsFor(1));

    expect(repo.getTurnUsage(SESSION_ID)).toEqual([
      usageRow(STT1, { sttAudioMs: 100 }),
      usageRow(LLM1, { llmPromptTokens: 20, llmCompletionTokens: 10, llmRequests: 1 }),
      usageRow(TTS1, { ttsChars: 31 }),
    ]);
    expect(errorLogs).toEqual([]);
  });

  it("DbTurnStore writes late usage and the usage of a turn with no flush at the session end", () => {
    const { repo, store, errorLogs } = setup();
    store.createSession({ timezone: "UTC", startedAt: 1000 });
    store.addUsage({ ...STT1, sttAudioMs: 100 });
    store.flushTurnMetrics(metricsFor(1));
    expect(repo.getTurnUsage(SESSION_ID)).toEqual([usageRow(STT1, { sttAudioMs: 100 })]);

    store.addUsage({ ...STT1, sttAudioMs: 40 });
    store.addUsage({ ...TTS2, ttsChars: 7 });
    store.persistSessionEnd("user_end_call", 5000);

    // Each count is written one time only.
    expect(repo.getTurnUsage(SESSION_ID)).toEqual([
      usageRow(STT1, { sttAudioMs: 140 }),
      usageRow(TTS2, { ttsChars: 7 }),
    ]);
    expect(store.usage).toEqual([
      usageRow(STT1, { sttAudioMs: 140 }),
      usageRow(TTS2, { ttsChars: 7 }),
    ]);
    expect(errorLogs).toEqual([]);
  });

  it("DbTurnStore writes nothing and throws nothing when createSession did not succeed", () => {
    const { repo, store } = setup();
    // No createSession call: the session row does not exist.
    expect(() => {
      store.addUsage({ ...STT1, sttAudioMs: 100 });
      store.flushTurnMetrics(metricsFor(1));
      store.addUsage({ ...TTS2, ttsChars: 7 });
      store.persistSessionEnd("user_end_call", 5000);
    }).not.toThrow();
    expect(repo.getTurnUsage(SESSION_ID)).toEqual([]);
    expect(store.usage).toEqual([
      usageRow(STT1, { sttAudioMs: 100 }),
      usageRow(TTS2, { ttsChars: 7 }),
    ]);
  });

  it("TracingTurnStore sends addUsage to the inner store", () => {
    const inner = new InMemoryTurnStore();
    const tracing = new TracingTurnStore({
      inner,
      sink: new NullSink(),
      turnTimer: new TurnTimer(),
      log: { warn: () => {} },
    });
    tracing.addUsage({ ...STT1, sttAudioMs: 20 });
    expect(inner.usage).toEqual([usageRow(STT1, { sttAudioMs: 20 })]);
  });

  it("TracingTurnStore around DbTurnStore stores the usage of a turn in SQLite", () => {
    const { repo, store } = setup();
    const tracing = new TracingTurnStore({
      inner: store,
      sink: new NullSink(),
      turnTimer: new TurnTimer(),
      log: { warn: () => {} },
    });
    tracing.createSession({ timezone: "UTC", startedAt: 1000 });
    tracing.addUsage({ ...STT1, sttAudioMs: 100 });
    tracing.flushTurnMetrics(metricsFor(1));
    tracing.addUsage({ ...TTS2, ttsChars: 7 });
    tracing.persistSessionEnd("user_end_call", 5000);
    expect(repo.getTurnUsage(SESSION_ID)).toEqual([
      usageRow(STT1, { sttAudioMs: 100 }),
      usageRow(TTS2, { ttsChars: 7 }),
    ]);
  });
});
