import type { ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToneClipSource } from "../adapters/fakes/clip-source.js";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import { AdapterError } from "../adapters/types.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import { SystemClock } from "../runtime/clock.js";
import { SessionRuntime, type SessionTransport } from "../runtime/session-runtime.js";
import { NodeTimerScheduler } from "../runtime/timers.js";
import { DEFAULT_SESSION_CONFIG } from "../session/config.js";
import { openDatabase, type DatabaseHandle } from "./client.js";
import { TurnRepository } from "./repo.js";
import { DbTurnStore, buildSessionConfigSnapshot } from "./turn-store.js";

function createTestLogger() {
  const debugLogs: Array<{ obj: unknown; msg?: string | undefined }> = [];
  const errorLogs: Array<{ obj: unknown; msg?: string | undefined }> = [];
  const noop = () => {};
  const logger = {
    level: "debug",
    debug: (obj: unknown, msg?: string) => {
      debugLogs.push({ obj, msg });
    },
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

  return { logger, debugLogs, errorLogs };
}

describe("DbTurnStore", () => {
  const handles: DatabaseHandle[] = [];

  afterEach(() => {
    for (const handle of handles.splice(0)) {
      handle.close();
    }
  });

  function setup(sessionId = "33333333-3333-4333-8333-333333333333") {
    const handle = openDatabase(":memory:");
    handles.push(handle);
    const repo = new TurnRepository(handle.db);
    const { logger, debugLogs, errorLogs } = createTestLogger();
    const store = new DbTurnStore({
      sessionId,
      repository: repo,
      sessionConfig: buildSessionConfigSnapshot({
        mode: "agent",
        config: DEFAULT_SESSION_CONFIG,
      }),
      logger,
      clock: new SystemClock(),
    });
    return { handle, repo, store, logger, debugLogs, errorLogs, sessionId };
  }

  it("defers DB writes until turn flush, logs flush duration at debug, and flushes aborted turns on session end", () => {
    const { repo, store, debugLogs, errorLogs, sessionId } = setup();

    // Before createSession, nothing exists in DB
    expect(repo.getSession(sessionId)).toBeNull();

    store.createSession({ timezone: "Asia/Kolkata", startedAt: 1000 });
    expect(repo.getSession(sessionId)?.session.config).toMatchObject({
      prompt_version: "voice-v3.3",
      tool_schema_version: "tools-v4",
    });
    store.upsertUserTurn(1, "Hello", 1100);
    // Not flushed before commit
    expect(repo.getSession(sessionId)!.transcript).toHaveLength(0);

    store.commitAgentTurn({
      turnId: 1,
      text: "Hi there!",
      spokenText: "Hi there!",
      ackText: "",
      replyText: "Hi there!",
      playedMs: 500,
      interrupted: false,
      heardEstimated: false,
      createdAt: 1200,
    });
    store.flushTurnMetrics({
      turn_id: 1,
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
    });

    const flushLog = debugLogs.find((l) => l.msg === "turn_db_flush");
    expect(flushLog).toBeDefined();
    expect(
      (flushLog!.obj as { durationMs?: number }).durationMs,
    ).toBeGreaterThanOrEqual(0);

    // Turn 2 stays open when session ends -> flushed as aborted
    store.upsertUserTurn(2, "Unfinished question", 1500);
    store.persistSessionEnd("ws_drop", 2000);

    const loaded = repo.getSession(sessionId)!;
    expect(loaded.session.ended_at).toBe(2000);
    expect(loaded.session.end_reason).toBe("ws_drop");
    expect(loaded.transcript).toHaveLength(3);
    expect(loaded.metrics).toHaveLength(2);
    expect(loaded.metrics[1]!.outcome).toBe("aborted");
    expect(errorLogs).toHaveLength(0);
  });

  it("logs an error and does not end or break the call when a database write fails", async () => {
    const { handle, repo, store, errorLogs, logger, sessionId } = setup();
    const scheduler = new NodeTimerScheduler();
    const sentEvents: ServerJsonEvent[] = [];
    let closedByTransport = false;

    const transport: SessionTransport = {
      sendJson(ev) {
        sentEvents.push(ev);
      },
      sendBinary() {},
      close() {
        closedByTransport = true;
      },
    };

    const sttAdapter = new FakeSttAdapter({
      scheduler,
      turns: [{ text: "First turn", latencyMs: 5 }, { text: "Second turn", latencyMs: 5 }],
    });
    const llmAdapter = new FakeLlmAdapter({
      scheduler,
      responses: [
        { kind: "reply", text: "First reply.", latencyMs: 5 },
        { kind: "reply", text: "Second reply.", latencyMs: 5 },
      ],
    });
    const ttsAdapter = new FakeTtsAdapter({
      scheduler,
      turns: [
        { durationMs: 40, firstAudioLatencyMs: 5 },
        { durationMs: 40, firstAudioLatencyMs: 5 },
      ],
    });

    const runtime = new SessionRuntime({
      sessionId,
      config: DEFAULT_SESSION_CONFIG,
      clock: new SystemClock(),
      scheduler,
      logger,
      vadAdapter: new FakeVadAdapter({
        labels: [
          { index: 1, startMs: 40, endMs: 320, text: "First turn" },
          { index: 2, startMs: 600, endMs: 880, text: "Second turn" },
        ],
      }),
      sttAdapter,
      llmAdapters: [llmAdapter],
      ttsAdapter,
      toolExecutor: new FakeToolExecutor({ scheduler }),
      clipSource: new ToneClipSource(DEFAULT_SESSION_CONFIG.clips),
      turnStore: store,
      turnTimer: new TurnTimer(),
      transport,
    });

    runtime.startSession("UTC", 1);
    await vi.waitFor(() => expect(runtime.state.state).toBe("LISTENING"), {
      timeout: 2000,
    });
    expect(repo.getSession(sessionId)).not.toBeNull();

    // Force DB error by closing the underlying SQLite handle mid-call
    handle.close();

    // Turn 1 runs and triggers DB flush failure (FakeVad emits speech_end at endMs + 576ms)
    const silenceFrame = new Uint8Array(640);
    for (let i = 0; i < 50; i += 1) {
      runtime.handleMicFrame(silenceFrame);
    }
    await vi.waitFor(() => expect(runtime.state.state).toBe("SPEAKING"), {
      timeout: 2000,
    });

    expect(closedByTransport).toBe(false);
    expect(runtime.isClosed).toBe(false);
    expect(runtime.state.state).toBe("SPEAKING");

    const audioEnd1 = sentEvents.find(
      (e): e is Extract<ServerJsonEvent, { type: "agent_audio_end" }> =>
        e.type === "agent_audio_end" && e.turn_id === 1,
    );
    expect(audioEnd1).toBeDefined();
    runtime.handlePlaybackDone(1, audioEnd1!.total_bytes / 48);
    await vi.waitFor(() => expect(runtime.state.state).toBe("LISTENING"), {
      timeout: 2000,
    });

    // Call remains alive in LISTENING and error was logged instead of crashing
    expect(runtime.state.state).toBe("LISTENING");
    expect(closedByTransport).toBe(false);
    expect(errorLogs.some((e) => e.msg === "db_flush_turn_failed")).toBe(true);
    expect(store.getLlmHistory()).toEqual([
      { role: "user", content: "First turn" },
      { role: "assistant", content: "First reply." },
    ]);

    runtime.close();
  });

  it("updates existing turn_metrics row in place when updateClientLatency arrives after flushTurnMetrics", () => {
    const { repo, store, sessionId } = setup("44444444-4444-4444-8444-444444444444");
    store.createSession({ timezone: "UTC", startedAt: 1000 });
    store.upsertUserTurn(1, "Hello", 1100);
    store.commitAgentTurn({
      turnId: 1,
      text: "Hi!",
      spokenText: "Hi!",
      ackText: "",
      replyText: "Hi!",
      playedMs: 120,
      interrupted: false,
      heardEstimated: false,
      createdAt: 1200,
    });
    store.flushTurnMetrics({
      turn_id: 1,
      t0_seq: 4,
      vad_end_ms: 576,
      stt_final_ms: 50,
      llm_first_token_ms: 40,
      first_sentence_ms: 10,
      tool_ms: null,
      first_sentence_start_ms: null,
      tool_start_ms: null,
      ack_audio_ms: null,
      tts_first_audio_ms: 30,
      total_ms: 706,
      total_client_ms: null,
      client_latency_source: null,
      detect_to_stop_ms: null,
      llm_provider: "fake",
      outcome: "ok",
      interrupted: false,
    });

    store.updateClientLatency(1, 2515.8, "outputLatency");

    const loaded = repo.getSession(sessionId)!;
    expect(loaded.metrics).toHaveLength(1);
    expect(loaded.metrics[0]!.total_client_ms).toBe(2515.8);
    expect(loaded.metrics[0]!.client_latency_source).toBe("outputLatency");
    expect(store.metrics).toHaveLength(1);
    expect(store.metrics[0]!.total_client_ms).toBe(2515.8);
    expect(store.metrics[0]!.client_latency_source).toBe("outputLatency");
  });

  it("tells if the call has an interrupted reply", () => {
    const { store } = setup("55555555-5555-4555-8555-555555555555");
    store.createSession({ timezone: "UTC", startedAt: 1000 });
    store.upsertUserTurn(1, "When will it arrive?", 1100);
    expect(store.hasInterruptedReply()).toBe(false);
    store.commitAgentTurn({
      turnId: 1,
      text: "It should...",
      ackText: "",
      replyText: "It should...",
      playedMs: 80,
      interrupted: true,
      heardEstimated: true,
      createdAt: 1200,
    });
    expect(store.hasInterruptedReply()).toBe(true);
  });

  it("persists recoverable LLM failover and retry errors to SQLite errors table (D1)", async () => {
    const { repo, store, logger, sessionId } = setup("55555555-5555-4555-8555-555555555555");
    const scheduler = new NodeTimerScheduler();
    const sentEvents: ServerJsonEvent[] = [];
    const transport: SessionTransport = {
      sendJson(ev) {
        sentEvents.push(ev);
      },
      sendBinary() {},
      close() {},
    };

    const primaryLlm = new FakeLlmAdapter({
      scheduler,
      model: "qwen/qwen3.8-27b",
      responses: [
        {
          kind: "error",
          error: new AdapterError({
            stage: "llm",
            code: "llm_rate_limit",
            message: "429 limit",
            retryable: true,
          }),
          latencyMs: 5,
        },
      ],
    });
    const backupLlm = new FakeLlmAdapter({
      scheduler,
      model: "openai/gpt-oss-120b",
      responses: [
        {
          kind: "error",
          error: new AdapterError({
            stage: "llm",
            code: "llm_tool_use_failed",
            message: "bad tool json",
            retryable: true,
          }),
          latencyMs: 5,
        },
        { kind: "reply", text: "Recovered reply.", latencyMs: 5 },
      ],
    });

    const runtime = new SessionRuntime({
      sessionId,
      config: {
        ...DEFAULT_SESSION_CONFIG,
        llmModels: [
          { provider: "groq", model: "qwen/qwen3.8-27b", reasoningEffort: "low", reasoningFormat: "parsed" },
          { provider: "groq", model: "openai/gpt-oss-120b", reasoningEffort: "low", reasoningFormat: "parsed" },
        ],
      },
      clock: new SystemClock(),
      scheduler,
      logger,
      vadAdapter: new FakeVadAdapter({
        labels: [{ index: 1, startMs: 40, endMs: 320, text: "Check order" }],
      }),
      sttAdapter: new FakeSttAdapter({
        scheduler,
        turns: [{ text: "Check order", latencyMs: 5 }],
      }),
      llmAdapters: [primaryLlm, backupLlm],
      ttsAdapter: new FakeTtsAdapter({
        scheduler,
        turns: [{ durationMs: 40, firstAudioLatencyMs: 5 }],
      }),
      toolExecutor: new FakeToolExecutor({ scheduler }),
      clipSource: new ToneClipSource(DEFAULT_SESSION_CONFIG.clips),
      turnStore: store,
      turnTimer: new TurnTimer(),
      transport,
    });

    runtime.startSession("UTC", 1);
    await vi.waitFor(() => expect(runtime.state.state).toBe("LISTENING"), { timeout: 2000 });

    const silenceFrame = new Uint8Array(640);
    for (let i = 0; i < 50; i += 1) {
      runtime.handleMicFrame(silenceFrame);
    }
    await vi.waitFor(() => expect(runtime.state.state).toBe("SPEAKING"), { timeout: 2000 });

    await vi.waitFor(
      () =>
        expect(
          sentEvents.some(
            (e) => e.type === "agent_audio_end" && e.turn_id === 1,
          ),
        ).toBe(true),
      { timeout: 2000 },
    );

    const audioEnd = sentEvents.find(
      (e): e is Extract<ServerJsonEvent, { type: "agent_audio_end" }> =>
        e.type === "agent_audio_end" && e.turn_id === 1,
    );
    expect(audioEnd).toBeDefined();
    runtime.handlePlaybackDone(1, audioEnd!.total_bytes / 48);
    await vi.waitFor(() => expect(runtime.state.state).toBe("LISTENING"), { timeout: 2000 });

    const loaded = repo.getSession(sessionId)!;
    expect(loaded.errors).toHaveLength(2);
    expect(loaded.errors[0]).toMatchObject({
      turn_id: 1,
      stage: "llm",
      code: "llm_rate_limit",
      recoverable: true,
    });
    expect(loaded.errors[0]!.message).toContain("failover");
    expect(loaded.errors[0]!.message).toContain("qwen/qwen3.8-27b");
    expect(loaded.errors[1]).toMatchObject({
      turn_id: 1,
      stage: "llm",
      code: "llm_tool_use_failed",
      recoverable: true,
    });
    expect(loaded.errors[1]!.message).toContain("retry");
    expect(loaded.errors[1]!.message).toContain("openai/gpt-oss-120b");

    runtime.close();
  });

  it("flushes clip turns, exposes store getters, builds deepgram config snapshot, and handles DB write errors cleanly", () => {
    const snap = buildSessionConfigSnapshot({
      mode: "agent",
      config: DEFAULT_SESSION_CONFIG,
      selection: {
        mode: "real",
        vad: "silero",
        stt: "deepgram",
        llm: "groq",
        tts: "deepgram",
      },
      ttsVoice: "aura-2-thalia-en",
    });
    expect(snap).toMatchObject({
      providers: {
        tts: { provider: "deepgram", voice: "aura-2-thalia-en" },
      },
    });

    const { handle, repo, store, debugLogs, errorLogs, sessionId } = setup(
      "77777777-7777-4777-8777-777777777777",
    );
    store.createSession({ timezone: "UTC", startedAt: 1000 });
    store.createSession({ timezone: "UTC", startedAt: 1000 }); // idempotent

    // Update client latency before flush -> merged on flushTurnMetrics
    store.updateClientLatency(1, 512.5, "baseLatency");
    store.upsertUserTurn(1, "Hi", 1100);
    store.commitAgentTurn({
      turnId: 1,
      text: "Hello!",
      spokenText: "Hello!",
      ackText: "",
      replyText: "Hello!",
      playedMs: 200,
      interrupted: false,
      heardEstimated: false,
      createdAt: 1200,
    });
    store.flushTurnMetrics({
      turn_id: 1,
      t0_seq: 1,
      vad_end_ms: 500,
      stt_final_ms: 40,
      llm_first_token_ms: 20,
      first_sentence_ms: 5,
      tool_ms: null,
      first_sentence_start_ms: null,
      tool_start_ms: null,
      ack_audio_ms: null,
      tts_first_audio_ms: 20,
      total_ms: 585,
      total_client_ms: null,
      client_latency_source: null,
      detect_to_stop_ms: null,
      llm_provider: "fake",
      outcome: "ok",
      interrupted: false,
    });

    store.persistError({
      turnId: 2,
      stage: "tts",
      code: "tts_timeout",
      message: "timed out",
      recoverable: true,
      at: 1300,
    });
    store.storeClipTurn({
      turnId: 2,
      clip: "fallback",
      text: "Sorry, I didn't catch that. Could you repeat?",
      createdAt: 1350,
    });

    expect(store.turns).toHaveLength(3);
    expect(store.toolCalls).toHaveLength(0);
    expect(store.errors).toHaveLength(1);
    expect(store.sessionEnd).toBeNull();
    expect(debugLogs.some((l) => l.msg === "clip_db_flush")).toBe(true);

    const loaded = repo.getSession(sessionId)!;
    expect(loaded.metrics[0]!.total_client_ms).toBe(512.5);
    expect(loaded.metrics[0]!.client_latency_source).toBe("baseLatency");
    expect(loaded.errors).toHaveLength(1);

    // Close DB handle and verify error-handling paths log instead of throwing
    handle.close();
    store.updateClientLatency(1, 600, "outputLatency");
    store.storeClipTurn({
      turnId: 3,
      clip: "goodbye",
      text: "Goodbye.",
      createdAt: 1400,
    });
    store.persistSessionEnd("user_end_call", 1500);
    expect(store.sessionEnd).toEqual({ reason: "user_end_call", at: 1500 });
    expect(errorLogs.some((l) => l.msg === "db_update_client_latency_failed")).toBe(true);
    expect(errorLogs.some((l) => l.msg === "db_flush_clip_failed")).toBe(true);
    expect(errorLogs.some((l) => l.msg === "db_end_session_failed")).toBe(true);

    // createSession failure when DB is closed
    const closedSetup = setup("88888888-8888-4888-8888-888888888888");
    closedSetup.handle.close();
    closedSetup.store.createSession({ timezone: "UTC", startedAt: 1000 });
    expect(closedSetup.errorLogs.some((l) => l.msg === "db_create_session_failed")).toBe(true);
  });
});
