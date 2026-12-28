import type { ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { ToneClipSource } from "../../adapters/fakes/clip-source.js";
import { FakeSttAdapter } from "../../adapters/fakes/fake-stt.js";
import { FakeTtsAdapter } from "../../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../../adapters/fakes/fake-vad.js";
import {
  AdapterError,
  type LlmAdapter,
  type SttSession,
  type ToolExecutor,
  type TtsSession,
  type VadSegmenter,
} from "../../adapters/types.js";
import { TurnTimer } from "../../metrics/turn-timer.js";
import { DEFAULT_SESSION_CONFIG, createInitialContext } from "../../session/config.js";
import type { ReducerEvent, SessionContext } from "../../session/types.js";
import { VirtualClock } from "../clock.js";
import { VirtualTimerScheduler } from "../timers.js";
import { InMemoryTurnStore } from "../turn-store.js";
import {
  emitVadEvents,
  runBurstSttPreroll,
  runFeedStt,
  runFeedVad,
  runSttFinalize,
  startSttReader,
} from "./audio.js";
import {
  DEFAULT_SYSTEM_PROMPT,
  emitStageError,
  getOrCreateAbortController,
  toStageErrorDetails,
  type AudioSinkPort,
  type RuntimeExecutorContext,
  type SessionTransport,
} from "./context.js";
import {
  abortAllControllers,
  abortTurnRequests,
  closeProviders,
  scheduleTimeout,
  scheduleWsPing,
} from "./lifecycle.js";
import { runStartLlm } from "./llm.js";
import { executeStoreEffect } from "./store.js";
import { runFailPendingTools, runTools } from "./tools.js";
import { runAckTts, runFlushChunker, runStreamLlmTokens } from "./tts.js";
import { executeWsEffect } from "./ws.js";

function emptyAsyncIterable<T>(): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: async () => ({ value: undefined as unknown as T, done: true }),
    }),
  };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function makeTestLogger(): {
  readonly logger: FastifyBaseLogger;
  readonly entries: Array<{
    readonly level: string;
    readonly obj: unknown;
    readonly msg?: string | undefined;
  }>;
} {
  const entries: Array<{
    readonly level: string;
    readonly obj: unknown;
    readonly msg?: string | undefined;
  }> = [];
  const logger = {
    debug: (obj: unknown, msg?: string) => entries.push({ level: "debug", obj, msg }),
    info: (obj: unknown, msg?: string) => entries.push({ level: "info", obj, msg }),
    warn: (obj: unknown, msg?: string) => entries.push({ level: "warn", obj, msg }),
    error: (obj: unknown, msg?: string) => entries.push({ level: "error", obj, msg }),
    child: () => logger,
  } as unknown as FastifyBaseLogger;
  return { logger, entries };
}

function createExecutorHarness(overrides?: {
  state?: Partial<SessionContext>;
  llmAdapters?: readonly LlmAdapter[];
  toolExecutor?: ToolExecutor;
  closed?: boolean;
}) {
  const clock = new VirtualClock(1000);
  const scheduler = new VirtualTimerScheduler(clock);
  const { logger, entries } = makeTestLogger();
  const enqueued: ReducerEvent[] = [];
  const sentJson: ServerJsonEvent[] = [];
  const closedCalls: Array<{ code: number; reason: string }> = [];
  let pingCount = 0;

  let state: SessionContext = {
    ...createInitialContext("sess-exec-test", DEFAULT_SESSION_CONFIG),
    ...overrides?.state,
  };
  let closed = overrides?.closed ?? false;
  let providersClosed = false;
  let lastSilentEnd = false;
  let endReason: SessionContext["state"] extends never ? never : import("@amadeus/protocol").EndReason | null = null;
  let vadSession: VadSegmenter | null = null;
  let sttSession: SttSession | null = null;
  let ttsSession: TtsSession | null = null;
  let lastSpeechStartSeq = 0;
  let echoRefAt: number | null = null;
  let cancelPing: (() => void) | null = null;

  const micFrames = new Map<number, Uint8Array>();
  const turnStore = new InMemoryTurnStore();
  const turnTimer = new TurnTimer();

  const transport: SessionTransport = {
    sendJson: (ev) => sentJson.push(ev),
    sendBinary: () => {},
    close: (code, reason) => closedCalls.push({ code, reason }),
    ping: () => {
      pingCount += 1;
    },
    getBufferedAmount: () => 0,
  };

  const audioSink: AudioSinkPort = {
    sendAudioStart: () => {},
    enqueuePcm: () => {},
    endTurn: () => {},
    abortTurn: () => {},
    drainUnpaced: () => {},
    dropAll: () => {},
    hasPending: () => false,
    getTelemetry: () => ({ bufferedAmount: 0, maxBufferedAmount: 0 }),
  };

  const defaultTools: ToolExecutor = {
    definitions: [],
    execute: async () => ({ ok: true }),
  };

  const ctx: RuntimeExecutorContext = {
    sessionId: "sess-exec-test",
    config: DEFAULT_SESSION_CONFIG,
    clock,
    scheduler,
    log: logger,
    vadAdapter: new FakeVadAdapter({ labels: [] }),
    sttAdapter: new FakeSttAdapter({ scheduler }),
    llmAdapters: overrides?.llmAdapters ?? [],
    ttsAdapter: new FakeTtsAdapter({ scheduler }),
    toolExecutor: overrides?.toolExecutor ?? defaultTools,
    clipSource: new ToneClipSource(DEFAULT_SESSION_CONFIG.clips),
    turnStore,
    turnTimer,
    transport,
    audioSink,
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    abortControllers: new Map(),
    pendingReplyTexts: new Map(),
    replyStreams: new Map(),
    knownIdsByTurn: new Map(),
    toolContexts: new Map(),
    replyFirstSent: new Set(),
    pendingTtsDone: new Map(),
    activeReplyKeyByTurn: new Map(),
    llmEmptyDiagnostics: new Map(),
    lastLlmPhaseAttempt: new Map(),
    deferredEndJson: [],
    getKnownOrderIds: () => [],
    recordKnownOrderIds: () => {},
    isClosed: () => closed,
    getState: () => state,
    enqueue: (ev) => enqueued.push(ev),
    getMicFrame: (seq) => micFrames.get(seq),
    burstPrerollFrom: () => [],
    getLastSpeechStartSeq: () => lastSpeechStartSeq,
    setLastSpeechStartSeq: (seq) => {
      lastSpeechStartSeq = seq;
    },
    getEchoRefAt: () => echoRefAt,
    setEchoRefAt: (at) => {
      echoRefAt = at;
    },
    isLastSilentEnd: () => lastSilentEnd,
    getEndReason: () => endReason,
    setEndReason: (r) => {
      endReason = r;
    },
    getVadSession: () => vadSession,
    getSttSession: () => sttSession,
    getTtsSession: () => ttsSession,
    setSessions: (v, s, t) => {
      vadSession = v;
      sttSession = s;
      ttsSession = t;
    },
    clearSessions: () => {
      const out = { vad: vadSession, stt: sttSession, tts: ttsSession };
      vadSession = null;
      sttSession = null;
      ttsSession = null;
      return out;
    },
    isProvidersClosed: () => providersClosed,
    markProvidersClosed: () => {
      providersClosed = true;
    },
    setLastPingSentAt: () => {},
    getCancelPing: () => cancelPing,
    setCancelPing: (c) => {
      cancelPing = c;
    },
  };

  return {
    ctx,
    clock,
    scheduler,
    entries,
    enqueued,
    sentJson,
    closedCalls,
    turnStore,
    turnTimer,
    micFrames,
    setClosed: (v: boolean) => {
      closed = v;
    },
    setState: (patch: Partial<SessionContext>) => {
      state = { ...state, ...patch };
    },
    setLastSilentEnd: (v: boolean) => {
      lastSilentEnd = v;
    },
    getPingCount: () => pingCount,
  };
}

describe("runtime/executors branch coverage", () => {
  it("context helpers cover non-Error values, null turnId, stt without turnId, and vad stage errors", () => {
    const h = createExecutorHarness({ state: { activeTurnId: null, captureTurnId: null } });

    expect(toStageErrorDetails("", "llm")).toEqual({
      stage: "llm",
      code: "llm_error",
      message: "Unexpected stage error",
      recoverable: true,
    });
    expect(
      toStageErrorDetails(
        new AdapterError({ stage: "tts", code: "tts_error", message: "bad", retryable: false }),
        "llm",
      ),
    ).toEqual({ stage: "tts", code: "tts_error", message: "bad", recoverable: false });

    emitStageError(h.ctx, "llm", "ignored");
    emitStageError(h.ctx, "stt", "stt boom");
    emitStageError(h.ctx, "vad", new Error("vad boom"));

    expect(h.enqueued).toEqual([
      {
        type: "STAGE_ERROR",
        at: 1000,
        stage: "stt",
        code: "stt_error",
        message: "stt boom",
        recoverable: true,
      },
      {
        type: "STAGE_ERROR",
        at: 1000,
        stage: "vad",
        code: "vad_error",
        message: "vad boom",
        recoverable: true,
      },
    ]);
  });

  it("audio executor covers closed reader, missing sessions, async VAD promise, and finalize failures", async () => {
    const h = createExecutorHarness({ state: { captureTurnId: null } });

    // Missing frame / sessions -> safe no-ops
    runFeedVad(h.ctx, 0, 1000);
    runBurstSttPreroll(h.ctx, 1);
    runFeedStt(h.ctx, 0);
    runSttFinalize(h.ctx, 1);

    h.micFrames.set(0, new Uint8Array(640));
    const asyncVad: VadSegmenter = {
      feedFrame: vi
        .fn<VadSegmenter["feedFrame"]>()
        .mockResolvedValueOnce([{ type: "speech_end", seq: 0, t0Seq: 0, vadEndMs: 20 }])
        .mockRejectedValueOnce("async vad fail"),
      reset: () => {},
      close: async () => {},
    };
    const failingStt: SttSession = {
      startTurn: () => {},
      push: () => {
        throw new Error("push failed");
      },
      finalize: vi
        .fn<SttSession["finalize"]>()
        .mockRejectedValueOnce(new Error("finalize reject"))
        .mockImplementationOnce(() => {
          throw new Error("finalize sync");
        }),
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: "partial", turnId: 1, text: "late" };
        },
      },
      close: async () => {},
    };
    const dummyTts: TtsSession = {
      startTurn: () => ({
        push: () => {},
        end: () => {},
        audio: emptyAsyncIterable(),
      }),
      close: async () => {},
    };
    h.ctx.setSessions(asyncVad, failingStt, dummyTts);

    runFeedVad(h.ctx, 0, 1020);
    runFeedVad(h.ctx, 0, 1040);
    await flushMicrotasks();

    runFeedStt(h.ctx, 0);
    runSttFinalize(h.ctx, 1);
    runSttFinalize(h.ctx, 1);
    await flushMicrotasks();

    expect(h.enqueued.some((e) => e.type === "STAGE_ERROR" && e.stage === "vad")).toBe(true);
    expect(
      h.enqueued.filter((e) => e.type === "STAGE_ERROR" && e.stage === "stt"),
    ).toHaveLength(3);

    // Closed state paths in startSttReader and emitVadEvents
    h.setClosed(true);
    startSttReader(h.ctx, failingStt);
    emitVadEvents(h.ctx, [{ type: "speech_confirm", seq: 1, startSeq: 0 }], 1060);
    emitVadEvents(h.ctx, [], 1060);
    await flushMicrotasks();
    expect(
      h.entries.some((e) => e.msg === "late_stt_event_dropped"),
    ).toBe(true);
    expect(
      h.entries.some((e) => e.msg === "late_vad_events_dropped"),
    ).toBe(true);

    // Rejected STT events iterator when open vs closed
    h.setClosed(false);
    const throwingStt: SttSession = {
      ...failingStt,
      events: {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            throw "stream died";
          },
        }),
      },
    };
    startSttReader(h.ctx, throwingStt);
    await flushMicrotasks();
    expect(h.enqueued.some((e) => e.type === "STT_DROP")).toBe(true);
  });

  it("lifecycle and ws executors cover closed timers, pings, abortTurnRequests cleanup, closeProviders, and null endReason", async () => {
    const h = createExecutorHarness();

    scheduleWsPing(h.ctx);
    h.scheduler.advanceBy(5000);
    expect(h.getPingCount()).toBe(1);

    // abortTurnRequests clears turn 1 keys and preserves turn 2 keys
    const ac1 = getOrCreateAbortController(h.ctx, 1, 1);
    const ac2 = getOrCreateAbortController(h.ctx, 2, 1);
    h.ctx.pendingReplyTexts.set("1:1", "one");
    h.ctx.pendingReplyTexts.set("2:1", "two");
    h.ctx.pendingTtsDone.set("1:1", 100);
    h.ctx.pendingTtsDone.set("2:1", 200);
    abortTurnRequests(h.ctx, 1);
    expect(ac1.signal.aborted).toBe(true);
    expect(ac2.signal.aborted).toBe(false);
    expect(h.ctx.pendingReplyTexts.has("1:1")).toBe(false);
    expect(h.ctx.pendingReplyTexts.has("2:1")).toBe(true);
    expect(h.ctx.pendingTtsDone.has("1:1")).toBe(false);
    expect(h.ctx.pendingTtsDone.has("2:1")).toBe(true);
    abortAllControllers(h.ctx);
    expect(ac2.signal.aborted).toBe(true);

    // Closed scheduleTimeout drops late timer; close_ws with null endReason falls back to "closed"
    scheduleTimeout(h.ctx, { type: "schedule_timeout", key: "silence", gen: 1, delayMs: 50 });
    h.setClosed(true);
    scheduleWsPing(h.ctx);
    h.scheduler.advanceBy(5000);
    expect(h.entries.some((e) => e.msg === "late_timer_dropped")).toBe(true);

    // closeProviders swallows rejections and is idempotent
    h.ctx.setSessions(
      { feedFrame: () => [], reset: () => {}, close: async () => { throw new Error("v"); } },
      {
        startTurn: () => {},
        push: () => {},
        finalize: async () => {},
        events: emptyAsyncIterable(),
        close: async () => { throw new Error("s"); },
      },
      {
        startTurn: () => ({
          push: () => {},
          end: () => {},
          audio: emptyAsyncIterable(),
        }),
        close: async () => { throw new Error("t"); },
      },
    );
    closeProviders(h.ctx);
    closeProviders(h.ctx);

    executeWsEffect(h.ctx, { type: "close_ws", code: 1000 });
    expect(h.closedCalls).toEqual([{ code: 1000, reason: "closed" }]);
  });

  it("sends the request again one time when the stream ends in a sentence with no done event (G34)", async () => {
    let requests = 0;
    const h = createExecutorHarness({
      state: { activeTurnId: 1, reqGen: 1, turnUserText: "hello" },
      llmAdapters: [
        {
          name: "fake",
          model: "m1",
          async *stream() {
            requests += 1;
            yield { type: "token", text: "Trailing fragment" };
          },
        },
      ],
    });

    runStartLlm(h.ctx, 1, 1, 0);
    await flushMicrotasks();
    expect(requests).toBe(2);
    expect(h.enqueued.some((e) => e.type === "LLM_FIRST_TOKEN")).toBe(false);
    expect(h.enqueued.filter((e) => e.type === "LLM_DONE")).toMatchObject([{ speakableChars: 0 }]);
  });

  it("llm, tools, store, and tts executors cover remaining edge and abort branches", async () => {
    // 1. llm: stream ends without done while lookahead buffers text, and stream throws after abort
    const h = createExecutorHarness({
      state: { activeTurnId: 1, reqGen: 1, turnUserText: "hello" },
      llmAdapters: [
        {
          name: "fake",
          model: "m1",
          async *stream() {
            yield { type: "token", text: "Trailing sentence." };
          },
        },
        {
          name: "fake",
          model: "m2",
          async *stream(_msgs, _tools, signal) {
            await Promise.resolve();
            if (signal.aborted) {
              throw new Error("aborted throw");
            }
            yield { type: "done", finishReason: "stop" };
          },
        },
      ],
    });

    runStartLlm(h.ctx, 1, 1, 0);
    await flushMicrotasks();
    expect(h.enqueued.some((e) => e.type === "LLM_FIRST_TOKEN")).toBe(true);
    expect(h.enqueued.some((e) => e.type === "LLM_DONE" && e.speakableChars > 0)).toBe(true);

    const ac = getOrCreateAbortController(h.ctx, 1, 2);
    runStartLlm(h.ctx, 1, 2, 1);
    ac.abort();
    await flushMicrotasks();
    expect(h.enqueued.some((e) => e.type === "STAGE_ERROR")).toBe(false);

    // 2. tools: aborted while execute resolves / rejects, missing toolCtx, multiple tool calls
    let resolveTool: (v: unknown) => void = () => {};
    let rejectTool: (e: unknown) => void = () => {};
    const toolExec: ToolExecutor = {
      definitions: [],
      execute: (name) => {
        if (name === "slow_resolve") {
          return new Promise((res) => {
            resolveTool = res;
          });
        }
        if (name === "slow_reject") {
          return new Promise((_res, rej) => {
            rejectTool = rej;
          });
        }
        return Promise.resolve({ order_id: "1042" });
      },
    };
    const hTools = createExecutorHarness({
      state: { activeTurnId: 1, reqGen: 1 },
      toolExecutor: toolExec,
    });
    hTools.ctx.toolContexts.set(1, {
      messages: [],
      pendingCalls: new Map(),
      resultsByCallId: new Map(),
      preToolText: "",
      lastAssistantCalls: [],
      hasFollowUp: false,
    });

    runTools(hTools.ctx, 1, 1, [
      { callId: "c1", name: "ok_tool" },
      { callId: "c2", name: "slow_resolve" },
      { callId: "c3", name: "slow_reject" },
    ]);
    await flushMicrotasks();
    getOrCreateAbortController(hTools.ctx, 1, 1).abort();
    resolveTool({ ok: true });
    rejectTool("non-error reject");
    await flushMicrotasks();
    expect(hTools.enqueued.filter((e) => e.type === "TOOL_RESULT")).toHaveLength(1);

    runFailPendingTools(hTools.ctx, 99, ["missing-call"], "tool_timeout");

    // 3. store: enqueue_tool_call error fallback & flush_turn_metrics with nullT0Seq & excludeFromHistory
    hTools.turnTimer.recordMicFrame(0, 1000);
    hTools.turnTimer.recordVadEnd(1, 0, 1020, 1000);
    executeStoreEffect(hTools.ctx, {
      type: "enqueue_tool_call",
      turnId: 99,
      callId: "c-err",
      name: "get_order_status",
      ok: false,
      durationMs: 10,
      error: "boom",
    });
    executeStoreEffect(hTools.ctx, {
      type: "enqueue_tool_call",
      turnId: 99,
      callId: "c-empty",
      name: "get_order_status",
      ok: false,
      durationMs: 10,
    });
    executeStoreEffect(hTools.ctx, {
      type: "flush_turn_metrics",
      turnId: 1,
      outcome: "ok",
      interrupted: false,
      nullT0Seq: true,
      excludeFromHistory: true,
    });
    expect(hTools.turnStore.toolCalls.some((tc) => tc.resultJson === '{"error":"boom"}')).toBe(
      true,
    );
    expect(hTools.turnStore.toolCalls.some((tc) => tc.resultJson === "{}")).toBe(true);

    // 4. tts: missing session, pendingReplyTexts, sync throw on startTurn/end, ack abort & error
    const hTts = createExecutorHarness();
    runFlushChunker(hTts.ctx, 1, 1); // missing stream
    hTts.ctx.pendingReplyTexts.set("1:1", "Legacy reply.");
    runStreamLlmTokens(hTts.ctx, 1, 1); // missing tts session
    runAckTts(hTts.ctx, 1, 1, "One moment."); // missing tts session
    expect(
      hTts.enqueued.filter((e) => e.type === "STAGE_ERROR" && e.stage === "tts"),
    ).toHaveLength(2);

    const throwTts: TtsSession = {
      startTurn: () => {
        throw new Error("startTurn sync fail");
      },
      close: async () => {},
    };
    hTts.ctx.setSessions(
      new FakeVadAdapter({ labels: [] }) as unknown as VadSegmenter,
      new FakeSttAdapter({ scheduler: hTts.scheduler }) as unknown as SttSession,
      throwTts,
    );
    runStreamLlmTokens(hTts.ctx, 2, 1);
    runAckTts(hTts.ctx, 2, 1, "Ack text");
    expect(
      hTts.enqueued.filter((e) => e.type === "STAGE_ERROR" && e.stage === "tts"),
    ).toHaveLength(4);

    // ttsTurn.end() throws + pendingTtsDone when replyFirstSent does not have key + ack abort mid-stream
    let abortAckTurn: (() => void) | null = null;
    const trickyTts: TtsSession = {
      startTurn: (turnId) => ({
        push: () => {},
        end: () => {
          if (turnId === 3) {
            throw new Error("end sync fail");
          }
        },
        audio: {
          async *[Symbol.asyncIterator]() {
            if (turnId === 3) {
              yield { type: "flushed" };
              return;
            }
            if (turnId === 4) {
              abortAckTurn?.();
              yield { type: "audio", pcm24k: new Uint8Array(480) };
              return;
            }
            throw new Error("ack async boom");
          },
        },
      }),
      close: async () => {},
    };
    hTts.ctx.setSessions(
      new FakeVadAdapter({ labels: [] }) as unknown as VadSegmenter,
      new FakeSttAdapter({ scheduler: hTts.scheduler }) as unknown as SttSession,
      trickyTts,
    );
    runStreamLlmTokens(hTts.ctx, 3, 1);
    runFlushChunker(hTts.ctx, 3, 1);
    await flushMicrotasks();
    expect(hTts.ctx.pendingTtsDone.get("3:1")).toBe(0);

    const acAck = getOrCreateAbortController(hTts.ctx, 4, 1);
    abortAckTurn = () => acAck.abort();
    runAckTts(hTts.ctx, 4, 1, "Order 1042");
    runAckTts(hTts.ctx, 5, 1, "Order 1042");
    await flushMicrotasks();
    expect(
      hTts.enqueued.some(
        (e) => e.type === "STAGE_ERROR" && e.stage === "tts" && e.turnId === 5,
      ),
    ).toBe(true);
  });
});

describe("runtime/executors usage reports", () => {
  it("after an STT report of a turn, later mic frames of the turn add nothing", async () => {
    const h = createExecutorHarness({ state: { captureTurnId: 1 } });
    const stt = await new FakeSttAdapter({ scheduler: h.scheduler }).open({
      sampleRate: 16000,
      channels: 1,
      encoding: "linear16",
    });
    const dummyTts: TtsSession = {
      startTurn: () => ({ push: () => {}, end: () => {}, audio: emptyAsyncIterable() }),
      close: async () => {},
    };
    h.ctx.setSessions(new FakeVadAdapter({ labels: [] }) as unknown as VadSegmenter, stt, dummyTts);
    for (let seq = 0; seq < 6; seq += 1) {
      h.micFrames.set(seq, new Uint8Array(640));
    }

    // Before the report: the pipeline count (3 frames * 20 ms = 60 ms).
    runBurstSttPreroll(h.ctx, 1);
    runFeedStt(h.ctx, 0);
    runFeedStt(h.ctx, 1);
    runFeedStt(h.ctx, 2);
    expect(h.turnStore.usage).toEqual([
      expect.objectContaining({ turnId: 1, stage: "stt", sttAudioMs: 60 }),
    ]);
    expect(h.turnStore.usage[0]).not.toHaveProperty("sttSource");

    // The report replaces the pipeline count.
    startSttReader(h.ctx, stt);
    stt.injectEvent({
      type: "final",
      turnId: 1,
      text: "hello",
      fromFinalize: true,
      usage: { audioMs: 200 },
    });
    await flushMicrotasks();
    expect(h.enqueued).toContainEqual({
      type: "STT_FINAL",
      at: 1000,
      turnId: 1,
      text: "hello",
      fromFinalize: true,
    });

    // Later mic frames of turn 1 add nothing.
    runFeedStt(h.ctx, 3);
    runFeedStt(h.ctx, 4);
    runFeedStt(h.ctx, 5);
    expect(stt.pushedFrames).toBe(6);
    expect(h.turnStore.usage).toEqual([
      {
        turnId: 1,
        stage: "stt",
        adapter: "fake-stt",
        model: "",
        sttAudioMs: 200,
        llmPromptTokens: 0,
        llmCompletionTokens: 0,
        llmRequests: 0,
        llmRequestsWithoutUsage: 0,
        ttsChars: 0,
        sttSource: "adapter",
      },
    ]);
    await stt.close();
  });

  it("after a TTS report of a TtsTurn, a later push of text to the same TtsTurn adds nothing", async () => {
    const h = createExecutorHarness();
    const pushed: string[] = [];
    const tts: TtsSession = {
      startTurn: () => ({
        push: (text) => {
          pushed.push(text);
        },
        end: () => {},
        audio: {
          async *[Symbol.asyncIterator]() {
            yield { type: "audio", pcm24k: new Uint8Array(480) };
            yield { type: "flushed", flushedChars: 12, usage: { chars: 5 } };
          },
        },
      }),
      close: async () => {},
    };
    h.ctx.setSessions(
      new FakeVadAdapter({ labels: [] }) as unknown as VadSegmenter,
      new FakeSttAdapter({ scheduler: h.scheduler }) as unknown as SttSession,
      tts,
    );

    // Before the report: the pipeline count of "Hello there." (12 characters).
    h.ctx.pendingReplyTexts.set("1:1", "Hello there.");
    runStreamLlmTokens(h.ctx, 1, 1);
    expect(h.turnStore.usage).toEqual([
      expect.objectContaining({ turnId: 1, stage: "tts", ttsChars: 12 }),
    ]);
    await flushMicrotasks();
    expect(
      h.enqueued.filter((e) => e.type === "TTS_FLUSHED").map((e) => e.type),
    ).toEqual(["TTS_FLUSHED"]);

    // A later push of text to the same TtsTurn adds nothing.
    h.ctx.replyStreams.get("1:1")!.bufferedSentences.push("More text.");
    runFlushChunker(h.ctx, 1, 1);
    expect(pushed).toEqual(["Hello there.", "More text."]);
    expect(h.turnStore.usage).toEqual([
      {
        turnId: 1,
        stage: "tts",
        adapter: "fake-tts",
        model: "",
        sttAudioMs: 0,
        llmPromptTokens: 0,
        llmCompletionTokens: 0,
        llmRequests: 0,
        llmRequestsWithoutUsage: 0,
        ttsChars: 5,
        ttsSource: "adapter",
      },
    ]);
  });
});
