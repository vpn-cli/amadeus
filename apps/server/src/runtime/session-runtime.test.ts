import { channel } from "node:diagnostics_channel";
import type { AudioStartKind, ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { ToneClipSource } from "../adapters/fakes/clip-source.js";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import {
  GroqLlmAdapter,
  type GroqLlmAdapterOptions,
} from "../adapters/llm/groq.js";
import { AdapterError, type LlmAdapter } from "../adapters/types.js";
import type { SessionConfig } from "../session/types.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import { buildSystemPromptWithTime } from "../pipeline/prompt.js";
import { DEFAULT_SESSION_CONFIG } from "../session/config.js";
import { VirtualClock } from "./clock.js";
import { DEFAULT_SYSTEM_PROMPT } from "./executors/context.js";
import {
  type AudioSinkCallbacks,
  type AudioSinkPort,
  SessionRuntime,
  type SessionTransport,
} from "./session-runtime.js";
import { VirtualTimerScheduler } from "./timers.js";
import { InMemoryTurnStore } from "./turn-store.js";

function createTestLogger(): {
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
  const make = (): FastifyBaseLogger =>
    ({
      level: "debug",
      debug: (obj: unknown, msg?: string) =>
        entries.push({ level: "debug", obj, msg }),
      info: (obj: unknown, msg?: string) =>
        entries.push({ level: "info", obj, msg }),
      warn: (obj: unknown, msg?: string) =>
        entries.push({ level: "warn", obj, msg }),
      error: (obj: unknown, msg?: string) =>
        entries.push({ level: "error", obj, msg }),
      fatal: (obj: unknown, msg?: string) =>
        entries.push({ level: "fatal", obj, msg }),
      trace: () => {},
      silent: () => {},
      child: () => make(),
    }) as unknown as FastifyBaseLogger;
  return { logger: make(), entries };
}

class MockSink implements AudioSinkPort {
  readonly #callbacks: AudioSinkCallbacks;
  readonly #clock: VirtualClock;
  readonly #transport: SessionTransport;
  readonly #sentFirst = new Set<string>();
  readonly #bytesByTurn = new Map<number, number>();
  readonly #seqByTurn = new Map<number, number>();
  readonly #queued: Array<{ readonly turnId: number; readonly kind: AudioStartKind; readonly pcm: Uint8Array }> = [];
  readonly #endedTurns = new Set<number>();
  drainCalled = false;
  dropCalled = false;

  constructor(
    callbacks: AudioSinkCallbacks,
    clock: VirtualClock,
    transport: SessionTransport,
  ) {
    this.#callbacks = callbacks;
    this.#clock = clock;
    this.#transport = transport;
  }

  sendAudioStart(turnId: number, kind: AudioStartKind): void {
    const key = `${turnId}:${kind}`;
    if (this.#sentFirst.has(key)) {
      return;
    }
    this.#transport.sendJson({
      type: "audio_start",
      turn_id: turnId,
      kind,
      seq: this.#seqByTurn.get(turnId) ?? 0,
    });
  }

  enqueuePcm(turnId: number, kind: AudioStartKind, pcm24k: Uint8Array): void {
    const key = `${turnId}:${kind}`;
    if (!this.#sentFirst.has(key)) {
      this.#sentFirst.add(key);
      this.#callbacks.onFirstFrameSent(turnId, kind, this.#clock.now());
    }
    const seq = this.#seqByTurn.get(turnId) ?? 0;
    this.#seqByTurn.set(turnId, seq + 1);
    this.#bytesByTurn.set(
      turnId,
      (this.#bytesByTurn.get(turnId) ?? 0) + pcm24k.byteLength,
    );
    this.#queued.push({ turnId, kind, pcm: pcm24k });
    this.#transport.sendBinary(pcm24k);
  }

  endTurn(turnId: number): void {
    this.#endedTurns.add(turnId);
    this.#transport.sendJson({
      type: "agent_audio_end",
      turn_id: turnId,
      total_bytes: this.#bytesByTurn.get(turnId) ?? 0,
    });
  }

  abortTurn(_turnId: number): void {
    void _turnId;
  }

  drainUnpaced(): void {
    this.drainCalled = true;
  }

  dropAll(): void {
    this.dropCalled = true;
    this.#queued.length = 0;
  }

  hasPending(): boolean {
    return false;
  }

  getTelemetry() {
    return { bufferedAmount: 0, maxBufferedAmount: 0 };
  }
}

async function flushMicrotasks(rounds = 30): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

async function advanceVirtual(
  scheduler: VirtualTimerScheduler,
  totalMs: number,
  stepMs = 10,
): Promise<void> {
  let remaining = totalMs;
  while (remaining > 0) {
    const step = Math.min(stepMs, remaining);
    scheduler.advanceBy(step);
    await flushMicrotasks();
    remaining -= step;
  }
  await flushMicrotasks();
}

function createHarness(options: {
  readonly vadOpenErrors?: readonly (AdapterError | null)[];
  readonly sttOpenErrors?: readonly (AdapterError | null)[];
  readonly ttsOpenErrors?: readonly (AdapterError | null)[];
  readonly sttTurns?: readonly import("../adapters/fakes/fake-stt.js").ScriptedSttTurn[];
  readonly llmResponses?: readonly import("../adapters/fakes/fake-llm.js").ScriptedLlmResponse[];
  readonly llmAdapters?: readonly LlmAdapter[];
  readonly createLlmAdapters?: (logger: FastifyBaseLogger) => readonly LlmAdapter[];
  readonly ttsTurns?: readonly import("../adapters/fakes/fake-tts.js").ScriptedTtsTurn[];
  readonly labels?: readonly import("../adapters/fakes/fake-vad.js").VadLabel[];
  readonly singleModel?: boolean;
  readonly config?: SessionConfig;
  readonly toolDefaultLatencyMs?: number;
} = {}) {
  const clock = new VirtualClock();
  const scheduler = new VirtualTimerScheduler(clock);
  const { logger, entries } = createTestLogger();
  const sentJson: ServerJsonEvent[] = [];
  const sentBinary: Uint8Array[] = [];
  const closedWith: Array<{ code: number; reason: string }> = [];
  const ping = vi.fn();

  const transport: SessionTransport = {
    sendJson: (ev) => sentJson.push(ev),
    sendBinary: (buf) => sentBinary.push(buf),
    close: (code, reason) => closedWith.push({ code, reason }),
    ping,
    getBufferedAmount: () => 0,
  };

  const vadAdapter = new FakeVadAdapter({
    labels: options.labels ?? [{ index: 1, startMs: 100, endMs: 500, text: "hi" }],
    ...(options.vadOpenErrors ? { openErrors: options.vadOpenErrors } : {}),
  });
  const sttAdapter = new FakeSttAdapter({
    scheduler,
    ...(options.sttOpenErrors ? { openErrors: options.sttOpenErrors } : {}),
    turns: options.sttTurns ?? [{ text: "hello", latencyMs: 40 }],
  });
  const llmAdapter = new FakeLlmAdapter({
    scheduler,
    responses: options.llmResponses ?? [{ kind: "reply", text: "Hi!", latencyMs: 20 }],
  });
  const ttsAdapter = new FakeTtsAdapter({
    scheduler,
    ...(options.ttsOpenErrors ? { openErrors: options.ttsOpenErrors } : {}),
    turns: options.ttsTurns ?? [{ durationMs: 100, firstAudioLatencyMs: 20 }],
  });
  const toolExecutor = new FakeToolExecutor({
    scheduler,
    ...(options.toolDefaultLatencyMs !== undefined
      ? { defaultLatencyMs: options.toolDefaultLatencyMs }
      : {}),
  });
  const turnStore = new InMemoryTurnStore();
  const turnTimer = new TurnTimer();

  const config = options.config
    ? options.config
    : options.singleModel
      ? {
          ...DEFAULT_SESSION_CONFIG,
          llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!],
        }
      : DEFAULT_SESSION_CONFIG;

  let sinkInstance: MockSink | null = null;
  const runtime = new SessionRuntime({
    sessionId: "sess-1",
    config,
    clock,
    scheduler,
    logger,
    vadAdapter,
    sttAdapter,
    llmAdapters: options.createLlmAdapters
      ? options.createLlmAdapters(logger)
      : (options.llmAdapters ?? [llmAdapter]),
    ttsAdapter,
    toolExecutor,
    clipSource: new ToneClipSource(config.clips),
    turnStore,
    turnTimer,
    transport,
    createAudioSink: (cb) => {
      sinkInstance = new MockSink(cb, clock, transport);
      return sinkInstance;
    },
  });

  return {
    clock,
    scheduler,
    logger,
    entries,
    sentJson,
    sentBinary,
    closedWith,
    ping,
    vadAdapter,
    sttAdapter,
    llmAdapter,
    ttsAdapter,
    toolExecutor,
    turnStore,
    turnTimer,
    runtime,
    getSink: () => sinkInstance!,
  };
}

type MockGroqDispatcher = NonNullable<GroqLlmAdapterOptions["dispatcher"]>;

interface MockGroqResponder {
  json(status: number, body: string): void;
  sse(chunks: readonly string[]): void;
}

function createMockGroqDispatcher(handlers: {
  readonly onModels: (responder: MockGroqResponder, callIndex: number) => void;
  readonly onChat?: (responder: MockGroqResponder, callIndex: number) => void;
}): {
  readonly dispatcher: MockGroqDispatcher;
  readonly dispatched: Array<{
    readonly origin: unknown;
    readonly path: unknown;
    readonly method: unknown;
  }>;
} {
  const netSocketCh = channel("net.client.socket");
  const connectedCh = channel("undici:client:connected");
  const sendHeadersCh = channel("undici:client:sendHeaders");
  const sharedSocket = { alpnProtocol: "h2", encrypted: true, once: () => {} };
  let socketConnected = false;
  let modelCalls = 0;
  let chatCalls = 0;
  const dispatched: Array<{
    readonly origin: unknown;
    readonly path: unknown;
    readonly method: unknown;
  }> = [];

  const dispatcher = {
    dispatch(
      opts: { readonly origin?: unknown; readonly path?: unknown; readonly method?: unknown },
      handler: {
        onRequestStart?(controller: unknown, context: unknown): void;
        onResponseStart?(
          controller: unknown,
          statusCode: number,
          headers: Record<string, string>,
          statusText: string,
        ): void;
        onResponseData?(controller: unknown, chunk: Buffer): void;
        onResponseEnd?(controller: unknown, trailers: Record<string, string>): void;
      },
    ): boolean {
      dispatched.push({ origin: opts.origin, path: opts.path, method: opts.method });
      const controller = {
        aborted: false,
        paused: false,
        reason: null,
        abort: () => {},
        pause: () => {},
        resume: () => {},
      };
      handler.onRequestStart?.(controller, null);
      if (!socketConnected) {
        socketConnected = true;
        netSocketCh.publish({ socket: sharedSocket });
        connectedCh.publish({
          socket: sharedSocket,
          connectParams: {
            host: "mock.groq.local",
            hostname: "mock.groq.local",
            protocol: "https:",
            port: "443",
            servername: "mock.groq.local",
            version: "h2",
          },
        });
      }
      sendHeadersCh.publish({
        request: opts,
        headers: `:method: ${String(opts.method)}\r\n`,
        socket: sharedSocket,
      });

      const responder: MockGroqResponder = {
        json(status: number, body: string): void {
          handler.onResponseStart?.(controller, status, { "content-type": "application/json" }, "OK");
          handler.onResponseData?.(controller, Buffer.from(body));
          handler.onResponseEnd?.(controller, {});
        },
        sse(chunks: readonly string[]): void {
          handler.onResponseStart?.(controller, 200, { "content-type": "text/event-stream" }, "OK");
          for (const chunk of chunks) {
            handler.onResponseData?.(controller, Buffer.from(chunk));
          }
          handler.onResponseEnd?.(controller, {});
        },
      };

      if (opts.path === "/openai/v1/models") {
        modelCalls += 1;
        handlers.onModels(responder, modelCalls);
      } else {
        chatCalls += 1;
        handlers.onChat?.(responder, chatCalls);
      }
      return true;
    },
  } as unknown as MockGroqDispatcher;

  return { dispatcher, dispatched };
}

function makeGroqAdapters(
  dispatcher: MockGroqDispatcher,
  models: readonly string[],
  logger: FastifyBaseLogger,
): readonly GroqLlmAdapter[] {
  const groqLogger = {
    warn: (obj: Record<string, unknown>, msg: string) => logger.warn(obj, msg),
    info: (obj: Record<string, unknown>, msg: string) => logger.info(obj, msg),
  };
  return models.map(
    (model) =>
      new GroqLlmAdapter({
        apiKey: "groq-secret",
        model,
        baseUrl: "https://mock.groq.local/openai/v1",
        dispatcher,
        logger: groqLogger,
      }),
  );
}

function feedMicFrames(
  h: Pick<ReturnType<typeof createHarness>, "clock" | "runtime">,
  count = 47,
): void {
  const frame = new Uint8Array(640);
  for (let i = 0; i < count; i += 1) {
    h.clock.advance(20);
    h.runtime.handleMicFrame(frame);
  }
}

describe("SessionRuntime", () => {
  it("prewarms on first attempt, tracks WS ping RTT, and cleans up on END_CALL", async () => {
    const h = createHarness();
    h.runtime.startSession("Asia/Kolkata", 1);
    await flushMicrotasks();

    expect(h.sentJson.map((e) => e.type)).toEqual(["session_ready", "state"]);
    expect(h.runtime.state.state).toBe("LISTENING");

    // Advance 5000 ms for WS ping + pong RTT = 40 ms
    h.scheduler.advanceBy(5000);
    expect(h.ping).toHaveBeenCalledTimes(1);
    h.clock.advance(40);
    h.runtime.handlePong();
    expect(h.turnTimer.getWsRttMs(300)).toBe(40);

    h.runtime.handleEndCall();
    expect(h.sentJson.at(-2)).toEqual({ type: "state", state: "ENDED" });
    expect(h.sentJson.at(-1)).toEqual({
      type: "call_ended",
      reason: "user_end_call",
    });
    expect(h.closedWith).toEqual([{ code: 1000, reason: "user_end_call" }]);
    expect(h.scheduler.liveCount).toBe(0);
    expect(h.vadAdapter.sessions[0]!.closed).toBe(true);
    expect(h.sttAdapter.sessions[0]!.closed).toBe(true);
    expect(h.ttsAdapter.sessions[0]!.closed).toBe(true);
  });

  it("retries prewarm once and succeeds when attempt 2 passes", async () => {
    const h = createHarness({
      sttOpenErrors: [
        new AdapterError({
          stage: "stt",
          code: "stt_connect_failed",
          message: "transient",
          retryable: false,
        }),
        null,
      ],
    });
    h.runtime.startSession("UTC", 1);
    await flushMicrotasks();

    expect(h.sentJson[0]).toMatchObject({ type: "session_ready" });
    expect(h.runtime.state.state).toBe("LISTENING");
    expect(h.vadAdapter.sessions[0]!.closed).toBe(true);
    expect(h.vadAdapter.sessions[1]!.closed).toBe(false);

    h.runtime.close();
    expect(h.scheduler.liveCount).toBe(0);
  });

  it("emits error -> state(ENDED) -> call_ended(internal_error) -> close(1011) after two prewarm failures", async () => {
    const err = new AdapterError({
      stage: "tts",
      code: "tts_connect_failed",
      message: "down",
      retryable: false,
    });
    const h = createHarness({
      ttsOpenErrors: [err, err],
    });
    h.runtime.startSession("UTC", 1);
    await flushMicrotasks();

    expect(h.sentJson.map((e) => e.type)).toEqual([
      "error",
      "state",
      "call_ended",
    ]);
    expect(h.sentJson[0]).toMatchObject({
      type: "error",
      code: "internal_error",
      stage: "tts",
      recoverable: false,
    });
    expect(h.sentJson[1]).toEqual({ type: "state", state: "ENDED" });
    expect(h.sentJson[2]).toEqual({
      type: "call_ended",
      reason: "internal_error",
    });
    expect(h.sentBinary).toHaveLength(0);
    expect(h.closedWith).toEqual([{ code: 1011, reason: "internal_error" }]);
    expect(h.scheduler.liveCount).toBe(0);
    expect(h.vadAdapter.sessions[0]!.closed).toBe(true);
    expect(h.vadAdapter.sessions[1]!.closed).toBe(true);
    expect(h.sttAdapter.sessions[0]!.closed).toBe(true);
    expect(h.sttAdapter.sessions[1]!.closed).toBe(true);
  });

  it("starts zero LLM calls on an empty STT_FINAL", async () => {
    const h = createHarness({
      sttTurns: [{ text: "   ", latencyMs: 30 }],
    });
    h.runtime.startSession("UTC", 1);
    await flushMicrotasks();

    const frame = new Uint8Array(640);
    // Feed 55 frames (1100 ms): confirm at seq 18 (356 ms), end at seq 54 (1076 ms)
    for (let i = 0; i <= 54; i += 1) {
      h.clock.advance(20);
      h.runtime.handleMicFrame(frame);
    }

    h.scheduler.advanceBy(40);
    await flushMicrotasks();

    expect(h.llmAdapter.recordedCalls).toHaveLength(0);
    expect(h.runtime.state.state).toBe("LISTENING");
    expect(h.runtime.state.captureTurnId).toBeNull();

    h.runtime.close();
    expect(h.scheduler.liveCount).toBe(0);
  });

  it("converts sync throw and async reject in adapters to STAGE_ERROR with no unhandled rejection", async () => {
    const h = createHarness({
      singleModel: true,
      labels: [
        { index: 1, startMs: 100, endMs: 500, text: "one" },
        { index: 2, startMs: 1400, endMs: 1800, text: "two" },
      ],
      sttTurns: [
        { text: "one", latencyMs: 20 },
        { text: "two", latencyMs: 20 },
      ],
      llmResponses: [
        {
          kind: "error",
          error: new AdapterError({
            stage: "llm",
            code: "llm_error",
            message: "sync fail",
            retryable: true,
          }),
          throwSync: true,
        },
        {
          kind: "error",
          error: new AdapterError({
            stage: "llm",
            code: "llm_stream_error",
            message: "async fail",
            retryable: true,
          }),
          latencyMs: 15,
        },
      ],
    });
    h.runtime.startSession("UTC", 1);
    await flushMicrotasks();

    const frame = new Uint8Array(640);
    for (let i = 0; i <= 54; i += 1) {
      h.clock.advance(20);
      h.runtime.handleMicFrame(frame);
    }
    await advanceVirtual(h.scheduler, 80);

    // Sync throw fell back cleanly to fallback clip in SPEAKING
    expect(
      h.sentJson.some((e) => e.type === "error" && e.code === "llm_error"),
    ).toBe(true);
    expect(h.runtime.state.state).toBe("SPEAKING");
    h.runtime.handlePlaybackDone(h.runtime.state.activeTurnId!, 2000);
    expect(h.runtime.state.state).toBe("LISTENING");

    // Second turn (frames 55..119) triggers async reject
    for (let i = 55; i <= 120; i += 1) {
      h.clock.advance(20);
      h.runtime.handleMicFrame(frame);
    }
    await advanceVirtual(h.scheduler, 100);

    expect(
      h.sentJson.some((e) => e.type === "error" && e.code === "llm_stream_error"),
    ).toBe(true);

    h.runtime.close();
    expect(h.scheduler.liveCount).toBe(0);
  });

  it("runs a tool turn with clip ack, updates TurnStore, and drops late callbacks after close", async () => {
    const h = createHarness({
      sttTurns: [{ text: "Check order 1042", latencyMs: 40 }],
      llmResponses: [
        {
          kind: "tool_call",
          calls: [
            {
              id: "c1",
              name: "get_order_status",
              argumentsJson: '{"order_id":"1042"}',
            },
          ],
          latencyMs: 20,
        },
        {
          kind: "reply",
          text: "Your order 1042 has shipped.",
          latencyMs: 20,
        },
      ],
    });
    h.runtime.startSession("Asia/Kolkata", 1);
    await flushMicrotasks();

    const frame = new Uint8Array(640);
    for (let i = 0; i <= 54; i += 1) {
      h.clock.advance(20);
      h.runtime.handleMicFrame(frame);
    }
    await advanceVirtual(h.scheduler, 150);

    expect(h.runtime.state.state).toBe("SPEAKING");
    const turnId = h.runtime.state.activeTurnId!;
    h.runtime.handlePlaybackDone(turnId, 700);
    expect(h.runtime.state.state).toBe("LISTENING");
    expect(h.turnStore.toolCalls).toHaveLength(1);
    expect(h.turnStore.metrics).toHaveLength(1);
    expect(h.turnStore.metrics[0]!.outcome).toBe("ok");

    h.runtime.handleWsClose();
    expect(h.runtime.isClosed).toBe(true);
    expect(h.scheduler.liveCount).toBe(0);

    // Late callback after close is dropped with debug log
    h.runtime.handleMicFrame(frame);
    expect(
      h.entries.some((e) => e.level === "debug" && e.msg === "late_runtime_event_dropped"),
    ).toBe(true);
  });

  it("drains queued goodbye audio unpaced before state(ENDED)/call_ended/close on graceful goodbye_close (H13)", async () => {
    const clock = new VirtualClock();
    const scheduler = new VirtualTimerScheduler(clock);
    const { logger } = createTestLogger();
    const sentJson: ServerJsonEvent[] = [];
    const sentBinary: Uint8Array[] = [];
    const wireOrder: string[] = [];
    const closedWith: Array<{ code: number; reason: string }> = [];

    const transport: SessionTransport = {
      sendJson: (ev) => {
        sentJson.push(ev);
        wireOrder.push(`json:${ev.type}`);
      },
      sendBinary: (buf) => {
        sentBinary.push(buf);
        wireOrder.push("bin:frame");
      },
      close: (code, reason) => {
        closedWith.push({ code, reason });
        wireOrder.push(`close:${code}`);
      },
      getBufferedAmount: () => 0,
    };

    const config = {
      ...DEFAULT_SESSION_CONFIG,
      silenceMs: 100,
      goodbyeCloseGraceMs: 10,
      clips: {
        ack: { bytes: 960 },
        fallback: { bytes: 960 },
        goodbye: { bytes: 72_000 }, // 1500 ms -> exceeds 500 ms pacing budget so 50 frames stay queued
      },
    };

    const runtime = new SessionRuntime({
      sessionId: "sess-h13-graceful",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: new FakeVadAdapter({ labels: [] }),
      sttAdapter: new FakeSttAdapter({ scheduler }),
      llmAdapters: [new FakeLlmAdapter({ scheduler })],
      ttsAdapter: new FakeTtsAdapter({ scheduler }),
      toolExecutor: new FakeToolExecutor({ scheduler }),
      clipSource: new ToneClipSource(config.clips),
      turnStore: new InMemoryTurnStore(),
      turnTimer: new TurnTimer(),
      transport,
    });

    runtime.startSession("UTC", 1);
    await flushMicrotasks();

    // Silence timeout triggers goodbye clip (75 frames); 25 send at once, 50 remain queued
    scheduler.advanceBy(100);
    await flushMicrotasks();
    expect(sentBinary.length).toBeLessThan(75);

    // Trigger goodbye_close timeout while frames are still queued -> must drain unpaced before ENDED/call_ended/close
    scheduler.advanceBy(1600);
    await flushMicrotasks();

    expect(sentBinary).toHaveLength(75);
    expect(wireOrder.slice(-4)).toEqual([
      "json:agent_audio_end",
      "json:state",
      "json:call_ended",
      "close:1000",
    ]);
    expect(closedWith).toEqual([{ code: 1000, reason: "silence_timeout" }]);
    expect(scheduler.liveCount).toBe(0);
  });

  it("drops queued audio immediately on silentEnd protocol violation and WS_CLOSE (H13)", async () => {
    const clock = new VirtualClock();
    const scheduler = new VirtualTimerScheduler(clock);
    const { logger } = createTestLogger();
    const sentJson: ServerJsonEvent[] = [];
    const sentBinary: Uint8Array[] = [];
    const closedWith: Array<{ code: number; reason: string }> = [];

    const transport: SessionTransport = {
      sendJson: (ev) => sentJson.push(ev),
      sendBinary: (buf) => sentBinary.push(buf),
      close: (code, reason) => closedWith.push({ code, reason }),
      getBufferedAmount: () => 0,
    };

    const config = {
      ...DEFAULT_SESSION_CONFIG,
      silenceMs: 100,
      clips: {
        ack: { bytes: 960 },
        fallback: { bytes: 960 },
        goodbye: { bytes: 72_000 },
      },
    };

    const runtime = new SessionRuntime({
      sessionId: "sess-h13-silent",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: new FakeVadAdapter({ labels: [] }),
      sttAdapter: new FakeSttAdapter({ scheduler }),
      llmAdapters: [new FakeLlmAdapter({ scheduler })],
      ttsAdapter: new FakeTtsAdapter({ scheduler }),
      toolExecutor: new FakeToolExecutor({ scheduler }),
      clipSource: new ToneClipSource(config.clips),
      turnStore: new InMemoryTurnStore(),
      turnTimer: new TurnTimer(),
      transport,
    });

    runtime.startSession("UTC", 1);
    await flushMicrotasks();

    scheduler.advanceBy(100);
    const countBeforeViolation = sentBinary.length;
    expect(countBeforeViolation).toBeLessThan(75);

    // Bad frame size triggers silentEnd -> drops queued frames instead of draining
    runtime.handleMicFrame(new Uint8Array(639));
    expect(sentBinary).toHaveLength(countBeforeViolation);
    expect(closedWith).toEqual([{ code: 1002, reason: "protocol_error" }]);
    expect(scheduler.liveCount).toBe(0);

    // Also verify WS_CLOSE drops queued audio
    const runtime2 = new SessionRuntime({
      sessionId: "sess-h13-wsclose",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: new FakeVadAdapter({ labels: [] }),
      sttAdapter: new FakeSttAdapter({ scheduler }),
      llmAdapters: [new FakeLlmAdapter({ scheduler })],
      ttsAdapter: new FakeTtsAdapter({ scheduler }),
      toolExecutor: new FakeToolExecutor({ scheduler }),
      clipSource: new ToneClipSource(config.clips),
      turnStore: new InMemoryTurnStore(),
      turnTimer: new TurnTimer(),
      transport,
    });
    const beforeWsClose = sentBinary.length;
    runtime2.startSession("UTC", 1);
    await flushMicrotasks();
    scheduler.advanceBy(100);
    const afterClipStart = sentBinary.length;
    expect(afterClipStart - beforeWsClose).toBeLessThan(75);
    runtime2.handleWsClose();
    expect(sentBinary.length).toBe(afterClipStart);
    expect(scheduler.liveCount).toBe(0);
  });

  it("handles model ack (preToolText), STT partials, tool error, and barge-in INTERRUPT", async () => {
    const h = createHarness({
      singleModel: true,
      labels: [
        { index: 1, startMs: 100, endMs: 500, text: "turn 1" },
        { index: 2, startMs: 2000, endMs: 2400, text: "turn 2" },
      ],
      sttTurns: [
        { interimText: "Check my", interimDelayMs: 10, text: "Check my order", latencyMs: 30 },
        { text: "Next question", latencyMs: 30 },
      ],
      llmResponses: [
        {
          kind: "tool_call",
          preToolText: "Let me check that for you.",
          calls: [
            {
              id: "c-err",
              name: "get_order_status",
              argumentsJson: '{"order_id":""}', // triggers tool validation error
            },
          ],
          latencyMs: 20,
        },
        {
          kind: "reply",
          text: "I could not find that order.",
          latencyMs: 20,
        },
        {
          kind: "reply",
          text: "Second reply.",
          latencyMs: 20,
        },
      ],
      ttsTurns: [
        { durationMs: 80, firstAudioLatencyMs: 10 },
        { durationMs: 200, firstAudioLatencyMs: 10 },
        { durationMs: 100, firstAudioLatencyMs: 10 },
      ],
    });
    h.runtime.startSession("Asia/Kolkata", 1);
    await flushMicrotasks();

    const frame = new Uint8Array(640);
    for (let i = 0; i <= 54; i += 1) {
      h.clock.advance(20);
      h.runtime.handleMicFrame(frame);
    }
    await advanceVirtual(h.scheduler, 150);

    expect(h.sentJson.some((e) => e.type === "transcript_partial")).toBe(true);
    expect(
      h.sentJson.some(
        (e) =>
          e.type === "agent_text" &&
          e.sentence_idx === 0 &&
          e.text === "Let me check that for you.",
      ),
    ).toBe(true);
    expect(
      h.sentJson.some(
        (e) => e.type === "tool_status" && e.phase === "failed",
      ),
    ).toBe(true);
    expect(h.turnStore.errors).toHaveLength(1);
    expect(h.turnStore.errors[0]).toMatchObject({
      turnId: 1,
      stage: "tool",
      code: "tool_error",
      recoverable: true,
    });
    expect(h.turnStore.errors[0]!.message).toContain("get_order_status");
    const followUpMessages = h.llmAdapter.recordedCalls[1]?.messages ?? [];
    expect(
      followUpMessages.some(
        (m) => m.role === "tool" && m.content?.includes("error") === true,
      ),
    ).toBe(true);
    expect(
      h.sentJson.some(
        (e) =>
          e.type === "agent_text" &&
          e.sentence_idx === 1 &&
          e.text === "I could not find that order.",
      ),
    ).toBe(true);
    expect(h.runtime.state.state).toBe("SPEAKING");

    // Barge-in during SPEAKING
    const turnId = h.runtime.state.activeTurnId!;
    h.runtime.handleInterrupt(turnId, 120, 25);
    expect(h.runtime.state.state).toBe("LISTENING");
    expect(h.turnStore.turns.some((t) => t.interrupted)).toBe(true);

    h.runtime.close();
    expect(h.scheduler.liveCount).toBe(0);
  });

  it("handles tool timeout (fail_pending_tools), empty LLM completion, and TTS/VAD errors", async () => {
    const clock = new VirtualClock();
    const scheduler = new VirtualTimerScheduler(clock);
    const { logger } = createTestLogger();
    const sentJson: ServerJsonEvent[] = [];
    const transport: SessionTransport = {
      sendJson: (ev) => sentJson.push(ev),
      sendBinary: () => {},
      close: () => {},
      getBufferedAmount: () => 0,
    };

    const config = {
      ...DEFAULT_SESSION_CONFIG,
      toolMs: 30,
      llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!],
      clips: {
        ack: { bytes: 28_800 },
        fallback: { bytes: 96_000 },
        goodbye: { bytes: 72_000 },
      },
    };
    const vadAdapter = new FakeVadAdapter({
      labels: [
        { index: 1, startMs: 100, endMs: 500, text: "u1" },
        { index: 2, startMs: 1400, endMs: 1800, text: "u2" },
        { index: 3, startMs: 3000, endMs: 3400, text: "u3" },
      ],
    });
    const sttAdapter = new FakeSttAdapter({
      scheduler,
      turns: [
        { text: "u1", latencyMs: 10 },
        { text: "u2", latencyMs: 10 },
        { text: "u3", latencyMs: 10 },
      ],
    });
    const llmAdapter = new FakeLlmAdapter({
      scheduler,
      responses: [
        {
          kind: "tool_call",
          calls: [{ id: "c-slow", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' }],
          latencyMs: 10,
        },
        { kind: "reply", text: "Timed out reply.", latencyMs: 10 },
        { kind: "reply", text: "", latencyMs: 10 }, // empty LLM -> fallback clip
        { kind: "reply", text: "TTS error turn.", latencyMs: 10 },
      ],
    });
    const ttsAdapter = new FakeTtsAdapter({
      scheduler,
      turns: [
        { durationMs: 80, firstAudioLatencyMs: 10 },
        {
          error: new AdapterError({
            stage: "tts",
            code: "tts_error",
            message: "tts failed",
            retryable: true,
          }),
          firstAudioLatencyMs: 10,
        },
      ],
    });
    const toolExecutor = new FakeToolExecutor({
      scheduler,
      behaviors: { get_order_status: { latencyMs: 500 } }, // exceeds toolMs: 30
    });
    const turnStore = new InMemoryTurnStore();

    const runtime = new SessionRuntime({
      sessionId: "sess-tool-timeout",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter,
      sttAdapter,
      llmAdapters: [llmAdapter],
      ttsAdapter,
      toolExecutor,
      clipSource: new ToneClipSource(config.clips),
      turnStore,
      turnTimer: new TurnTimer(),
      transport,
    });

    runtime.startSession("UTC", 1);
    await flushMicrotasks();

    const frame = new Uint8Array(640);
    // Turn 1: tool timeout -> follow-up LLM -> playback_done
    for (let i = 0; i <= 54; i += 1) {
      clock.advance(20);
      runtime.handleMicFrame(frame);
    }
    await advanceVirtual(scheduler, 150);
    expect(
      sentJson.some((e) => e.type === "tool_status" && e.phase === "failed"),
    ).toBe(true);
    expect(turnStore.toolCalls[0]?.ok).toBe(false);
    runtime.handlePlaybackDone(runtime.state.activeTurnId!, 100);

    // Turn 2: empty LLM -> fallback clip -> playback_done
    for (let i = 55; i <= 120; i += 1) {
      clock.advance(20);
      runtime.handleMicFrame(frame);
    }
    await advanceVirtual(scheduler, 80);
    expect(runtime.state.state).toBe("SPEAKING");
    runtime.handlePlaybackDone(runtime.state.activeTurnId!, 1000);

    // Turn 3: TTS error -> fallback clip
    for (let i = 121; i <= 200; i += 1) {
      clock.advance(20);
      runtime.handleMicFrame(frame);
    }
    await advanceVirtual(scheduler, 80);
    expect(
      sentJson.some((e) => e.type === "error" && e.code === "tts_error"),
    ).toBe(true);

    runtime.close();
    expect(scheduler.liveCount).toBe(0);
  });

  it("handles async VadSegmenter promises, STT error events, empty llmAdapters, and deferred TTS_DONE after long ack", async () => {
    const clock = new VirtualClock();
    const scheduler = new VirtualTimerScheduler(clock);
    const { logger } = createTestLogger();
    const sentJson: ServerJsonEvent[] = [];
    const transport: SessionTransport = {
      sendJson: (ev) => sentJson.push(ev),
      sendBinary: () => {},
      close: () => {},
      getBufferedAmount: () => 0,
    };

    const config = {
      ...DEFAULT_SESSION_CONFIG,
      llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!],
    };

    // 1. Test async VadSegmenter + STT error + deferred TTS_DONE (ack 600 ms > 500 ms pacing budget)
    const vadSession = {
      feedFrame: async (_frame: Uint8Array, seq: number) => {
        if (seq === 5 || seq === 26) {
          return [{ type: "speech_confirm" as const, seq, startSeq: Math.max(0, seq - 2) }];
        }
        if (seq === 20) {
          return [{ type: "speech_end" as const, seq, t0Seq: 18, vadEndMs: 576 }];
        }
        return [];
      },
      reset: () => {},
      close: async () => {},
    };
    const sttAdapter = new FakeSttAdapter({
      scheduler,
      turns: [{ text: "check", latencyMs: 10 }],
    });
    const llmAdapter = new FakeLlmAdapter({
      scheduler,
      responses: [
        {
          kind: "tool_call",
          preToolText: "Checking now.",
          calls: [{ id: "c1", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' }],
          latencyMs: 10,
        },
        { kind: "reply", text: "It is 3 PM.", latencyMs: 10 },
      ],
    });
    const ttsAdapter = new FakeTtsAdapter({
      scheduler,
      turns: [
        { durationMs: 600, firstAudioLatencyMs: 5 }, // > 500 ms ack delays first reply frame
        { durationMs: 80, firstAudioLatencyMs: 5 },
      ],
    });

    const rt1 = new SessionRuntime({
      sessionId: "sess-async-vad",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: { name: "async-vad", open: async () => vadSession },
      sttAdapter,
      llmAdapters: [llmAdapter],
      ttsAdapter,
      toolExecutor: new FakeToolExecutor({ scheduler }),
      clipSource: new ToneClipSource(config.clips),
      turnStore: new InMemoryTurnStore(),
      turnTimer: new TurnTimer(),
      transport,
    });

    rt1.startSession("UTC", 1);
    await flushMicrotasks();

    const frame = new Uint8Array(640);
    for (let i = 0; i <= 25; i += 1) {
      clock.advance(20);
      rt1.handleMicFrame(frame);
      await flushMicrotasks(4);
    }
    await advanceVirtual(scheduler, 300);
    expect(rt1.state.state).toBe("SPEAKING");
    expect(sentJson.some((e) => e.type === "agent_audio_end")).toBe(true);
    rt1.handlePlaybackDone(rt1.state.activeTurnId!, 680);

    // Inject STT error event while capturing
    clock.advance(20);
    rt1.handleMicFrame(frame);
    await flushMicrotasks();
    sttAdapter.sessions[0]!.injectEvent({
      type: "error",
      error: new AdapterError({
        stage: "stt",
        code: "stt_error",
        message: "bad",
        retryable: true,
      }),
    });
    await flushMicrotasks();
    expect(sentJson.some((e) => e.type === "error" && e.code === "stt_error")).toBe(true);
    rt1.close();

    // 2. Test empty llmAdapters -> fallback
    const sentJson2: ServerJsonEvent[] = [];
    const rt2 = new SessionRuntime({
      sessionId: "sess-no-llm",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: new FakeVadAdapter({
        labels: [{ index: 1, startMs: 100, endMs: 300, text: "hi" }],
      }),
      sttAdapter: new FakeSttAdapter({
        scheduler,
        turns: [{ text: "hello", latencyMs: 10 }],
      }),
      llmAdapters: [],
      ttsAdapter: new FakeTtsAdapter({ scheduler }),
      toolExecutor: new FakeToolExecutor({ scheduler }),
      clipSource: new ToneClipSource(config.clips),
      turnStore: new InMemoryTurnStore(),
      turnTimer: new TurnTimer(),
      transport: {
        sendJson: (ev) => sentJson2.push(ev),
        sendBinary: () => {},
        close: () => {},
      },
    });
    rt2.startSession("UTC", 1);
    await flushMicrotasks();
    for (let i = 0; i <= 45; i += 1) {
      clock.advance(20);
      rt2.handleMicFrame(frame);
    }
    await advanceVirtual(scheduler, 50);
    expect(sentJson2.some((e) => e.type === "error" && e.code === "llm_error")).toBe(true);
    rt2.close();
    expect(scheduler.liveCount).toBe(0);

    // 3. Test mid-prewarm close (resolves after close), VAD reject, STT finalize reject, and TTS startTurn sync throw
    let resolveLateVad!: (s: import("../adapters/types.js").VadSegmenter) => void;
    const rt3 = new SessionRuntime({
      sessionId: "sess-prewarm-abort",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: {
        name: "slow-vad",
        open: () =>
          new Promise((res) => {
            resolveLateVad = res;
          }),
      },
      sttAdapter: new FakeSttAdapter({ scheduler }),
      llmAdapters: [llmAdapter],
      ttsAdapter: new FakeTtsAdapter({ scheduler }),
      toolExecutor: new FakeToolExecutor({ scheduler }),
      clipSource: new ToneClipSource(config.clips),
      turnStore: new InMemoryTurnStore(),
      turnTimer: new TurnTimer(),
      transport,
    });
    rt3.startSession("UTC", 1);
    rt3.close();
    const closedLateVad = vi.fn(async () => {});
    resolveLateVad({
      feedFrame: () => [],
      reset: () => {},
      close: closedLateVad,
    });
    await flushMicrotasks();
    expect(closedLateVad).toHaveBeenCalledTimes(1);
    expect(rt3.isClosed).toBe(true);

    const sentJson4: ServerJsonEvent[] = [];
    const rt4 = new SessionRuntime({
      sessionId: "sess-vad-stt-err",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: {
        name: "err-vad",
        open: async () => ({
          feedFrame: async (_f: Uint8Array, seq: number) => {
            if (seq === 2) {
              throw new AdapterError({
                stage: "vad",
                code: "vad_error",
                message: "vad failed",
                retryable: false,
              });
            }
            return [];
          },
          reset: () => {},
          close: async () => {},
        }),
      },
      sttAdapter: new FakeSttAdapter({ scheduler }),
      llmAdapters: [llmAdapter],
      ttsAdapter: new FakeTtsAdapter({ scheduler }),
      toolExecutor: new FakeToolExecutor({ scheduler }),
      clipSource: new ToneClipSource(config.clips),
      turnStore: new InMemoryTurnStore(),
      turnTimer: new TurnTimer(),
      transport: {
        sendJson: (ev) => sentJson4.push(ev),
        sendBinary: () => {},
        close: () => {},
      },
    });
    rt4.startSession("UTC", 1);
    await flushMicrotasks();
    for (let i = 0; i <= 3; i += 1) {
      clock.advance(20);
      rt4.handleMicFrame(frame);
      await flushMicrotasks(4);
    }
    expect(sentJson4.some((e) => e.type === "error" && e.code === "vad_error")).toBe(true);
    expect(rt4.isClosed).toBe(true);
    expect(scheduler.liveCount).toBe(0);

    // 4. Test STT push/finalize throws, TTS startTurn sync throw, and ack TTS async error
    const sentJson5: ServerJsonEvent[] = [];
    const rt5 = new SessionRuntime({
      sessionId: "sess-sync-throws",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: new FakeVadAdapter({
        labels: [
          { index: 1, startMs: 100, endMs: 300, text: "a" },
          { index: 2, startMs: 1200, endMs: 1400, text: "b" },
        ],
      }),
      sttAdapter: {
        name: "err-stt",
        capabilities: { streaming: true, partials: true },
        open: async () => ({
          startTurn: () => {},
          push: () => {
            throw new Error("push_fail");
          },
          finalize: async () => {
            throw new Error("finalize_fail");
          },
          events: {
            [Symbol.asyncIterator]() {
              return {
                next: async () => {
                  throw new Error("stt_stream_drop");
                },
              };
            },
          },
          close: async () => {},
        }),
      },
      llmAdapters: [llmAdapter],
      ttsAdapter: new FakeTtsAdapter({ scheduler }),
      toolExecutor: new FakeToolExecutor({ scheduler }),
      clipSource: new ToneClipSource(config.clips),
      turnStore: new InMemoryTurnStore(),
      turnTimer: new TurnTimer(),
      transport: {
        sendJson: (ev) => sentJson5.push(ev),
        sendBinary: () => {},
        close: () => {},
      },
    });
    rt5.startSession("UTC", 1);
    await flushMicrotasks();
    for (let i = 0; i <= 45; i += 1) {
      clock.advance(20);
      rt5.handleMicFrame(frame);
    }
    await advanceVirtual(scheduler, 50);
    expect(sentJson5.some((e) => e.type === "error" && e.stage === "stt")).toBe(true);
    rt5.close();

    // 5. Test TTS startTurn sync throw and ack TTS async error
    const turnStore6 = new InMemoryTurnStore();
    const sentJson6: ServerJsonEvent[] = [];
    const rt6 = new SessionRuntime({
      sessionId: "sess-tts-throws",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: new FakeVadAdapter({
        labels: [
          { index: 1, startMs: 100, endMs: 300, text: "a" },
          { index: 2, startMs: 1200, endMs: 1400, text: "b" },
        ],
      }),
      sttAdapter: new FakeSttAdapter({
        scheduler,
        turns: [
          { text: "first", latencyMs: 10 },
          { text: "second", latencyMs: 10 },
        ],
      }),
      llmAdapters: [
        new FakeLlmAdapter({
          scheduler,
          responses: [
            { kind: "reply", text: "Reply sync fail", latencyMs: 10 },
            {
              kind: "tool_call",
              preToolText: "Wait a sec.",
              calls: [{ id: "c1", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' }],
              latencyMs: 10,
            },
            { kind: "reply", text: "Done", latencyMs: 10 },
          ],
        }),
      ],
      ttsAdapter: new FakeTtsAdapter({
        scheduler,
        turns: [
          {
            throwSync: true,
            error: new AdapterError({
              stage: "tts",
              code: "tts_not_open",
              message: "sync",
              retryable: true,
            }),
          },
          {
            error: new AdapterError({
              stage: "tts",
              code: "tts_ws_error",
              message: "ack failed",
              retryable: true,
            }),
            firstAudioLatencyMs: 5,
          },
          { durationMs: 80, firstAudioLatencyMs: 5 },
        ],
      }),
      toolExecutor: new FakeToolExecutor({ scheduler }),
      clipSource: new ToneClipSource(config.clips),
      turnStore: turnStore6,
      turnTimer: new TurnTimer(),
      transport: {
        sendJson: (ev) => sentJson6.push(ev),
        sendBinary: () => {},
        close: () => {},
      },
    });
    rt6.startSession("UTC", 1);
    await flushMicrotasks();
    for (let i = 0; i <= 45; i += 1) {
      clock.advance(20);
      rt6.handleMicFrame(frame);
    }
    await advanceVirtual(scheduler, 50);
    expect(turnStore6.errors.some((e) => e.code === "tts_not_open")).toBe(true);
    // Aborted by next turn's speech or end
    for (let i = 46; i <= 105; i += 1) {
      clock.advance(20);
      rt6.handleMicFrame(frame);
    }
    await advanceVirtual(scheduler, 60);
    expect(turnStore6.errors.some((e) => e.code === "tts_ws_error")).toBe(true);
    rt6.close();
    rt6.close(); // idempotent close
    rt6.handlePong(); // no-op when closed
    expect(scheduler.liveCount).toBe(0);

    // 6. Test non-AdapterError prewarm failure, handlePong before ping, and sync VAD throw
    const rt7 = new SessionRuntime({
      sessionId: "sess-non-adapter-prewarm",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: {
        name: "boom-vad",
        open: async () => {
          throw new Error("generic_open_err");
        },
      },
      sttAdapter: new FakeSttAdapter({ scheduler }),
      llmAdapters: [llmAdapter],
      ttsAdapter: new FakeTtsAdapter({ scheduler }),
      toolExecutor: new FakeToolExecutor({ scheduler }),
      clipSource: new ToneClipSource(config.clips),
      turnStore: new InMemoryTurnStore(),
      turnTimer: new TurnTimer(),
      transport: {
        sendJson: () => {},
        sendBinary: () => {},
        close: () => {},
      },
    });
    rt7.handlePong(); // before ping
    rt7.startSession("UTC", 1);
    await flushMicrotasks();
    expect(rt7.isClosed).toBe(true);

    // 7. Test sync throw in vad.feedFrame + abort mid-LLM/tool
    const rt8 = new SessionRuntime({
      sessionId: "sess-vad-sync-abort",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: {
        name: "sync-vad",
        open: async () => ({
          feedFrame: (_f: Uint8Array, seq: number) => {
            if (seq === 1) {
              throw "string_vad_err";
            }
            return [];
          },
          reset: () => {},
          close: async () => {},
        }),
      },
      sttAdapter: new FakeSttAdapter({ scheduler }),
      llmAdapters: [llmAdapter],
      ttsAdapter: new FakeTtsAdapter({ scheduler }),
      toolExecutor: new FakeToolExecutor({ scheduler }),
      clipSource: new ToneClipSource(config.clips),
      turnStore: new InMemoryTurnStore(),
      turnTimer: new TurnTimer(),
      transport: {
        sendJson: () => {},
        sendBinary: () => {},
        close: () => {},
      },
    });
    rt8.startSession("UTC", 1);
    await flushMicrotasks();
    clock.advance(20);
    rt8.handleMicFrame(frame);
    clock.advance(20);
    rt8.handleMicFrame(frame);
    await flushMicrotasks();
    rt8.close();
    expect(scheduler.liveCount).toBe(0);

    // 8. Test > 256 mic frames ring eviction and mid-tool WS_CLOSE abort
    const rt9 = new SessionRuntime({
      sessionId: "sess-evict-tool-abort",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: new FakeVadAdapter({
        labels: [{ index: 1, startMs: 5200, endMs: 5400, text: "late" }],
      }),
      sttAdapter: new FakeSttAdapter({
        scheduler,
        turns: [{ text: "tool", latencyMs: 10 }],
      }),
      llmAdapters: [
        new FakeLlmAdapter({
          scheduler,
          responses: [
            {
              kind: "tool_call",
              calls: [{ id: "c1", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' }],
              latencyMs: 10,
            },
          ],
        }),
      ],
      ttsAdapter: new FakeTtsAdapter({ scheduler }),
      toolExecutor: new FakeToolExecutor({
        scheduler,
        behaviors: { get_order_status: { latencyMs: 200 } },
      }),
      clipSource: new ToneClipSource(config.clips),
      turnStore: new InMemoryTurnStore(),
      turnTimer: new TurnTimer(),
      transport: {
        sendJson: () => {},
        sendBinary: () => {},
        close: () => {},
      },
    });
    rt9.startSession("UTC", 1);
    await flushMicrotasks();
    for (let i = 0; i <= 305; i += 1) {
      clock.advance(20);
      rt9.handleMicFrame(frame);
    }
    await advanceVirtual(scheduler, 40);
    // WS_CLOSE while tool is in flight
    rt9.handleWsClose();
    await advanceVirtual(scheduler, 200);
    expect(rt9.isClosed).toBe(true);
    expect(scheduler.liveCount).toBe(0);
  });

  it("defers state(ENDED) and call_ended until queued goodbye audio drains on PLAYBACK_DONE", async () => {
    const clock = new VirtualClock();
    const scheduler = new VirtualTimerScheduler(clock);
    const { logger } = createTestLogger();
    const wireOrder: string[] = [];
    const sentBinary: Uint8Array[] = [];
    const closedWith: Array<{ code: number; reason: string }> = [];

    const config = {
      ...DEFAULT_SESSION_CONFIG,
      silenceMs: 100,
      clips: {
        ack: { bytes: 960 },
        fallback: { bytes: 960 },
        goodbye: { bytes: 72_000 },
      },
    };

    const runtime = new SessionRuntime({
      sessionId: "sess-deferred-end",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: new FakeVadAdapter({ labels: [] }),
      sttAdapter: new FakeSttAdapter({ scheduler }),
      llmAdapters: [new FakeLlmAdapter({ scheduler })],
      ttsAdapter: new FakeTtsAdapter({ scheduler }),
      toolExecutor: new FakeToolExecutor({ scheduler }),
      clipSource: new ToneClipSource(config.clips),
      turnStore: new InMemoryTurnStore(),
      turnTimer: new TurnTimer(),
      transport: {
        sendJson: (ev) => wireOrder.push(`json:${ev.type}`),
        sendBinary: (buf) => {
          sentBinary.push(buf);
          wireOrder.push("bin:frame");
        },
        close: (code, reason) => {
          closedWith.push({ code, reason });
          wireOrder.push(`close:${code}`);
        },
        getBufferedAmount: () => 0,
      },
    });

    runtime.startSession("UTC", 1);
    await flushMicrotasks();

    // Silence timeout sends 25 frames immediately and queues 50 frames.
    await advanceVirtual(scheduler, 100);
    expect(sentBinary.length).toBeLessThan(75);
    const goodbyeTurnId = runtime.state.activeTurnId!;

    // Trigger PLAYBACK_DONE while 50 frames remain queued -> defers state(ENDED) & call_ended.
    runtime.handlePlaybackDone(goodbyeTurnId, 1500);
    expect(sentBinary).toHaveLength(75);
    expect(wireOrder.slice(-4)).toEqual([
      "json:agent_audio_end",
      "json:state",
      "json:call_ended",
      "close:1000",
    ]);
    expect(closedWith).toEqual([{ code: 1000, reason: "silence_timeout" }]);
    expect(scheduler.liveCount).toBe(0);
  });

  it("excludes aborted turn from history on THINKING barge-in (Row 8) and cleans pendingTtsDone on END_CALL", async () => {
    const clock = new VirtualClock();
    const scheduler = new VirtualTimerScheduler(clock);
    const { logger } = createTestLogger();
    const sentJson: ServerJsonEvent[] = [];

    const config = {
      ...DEFAULT_SESSION_CONFIG,
      ackEndGraceMs: 20,
      llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!],
    };

    // Part 1: Row 8 (VAD_SPEECH_CONFIRM in THINKING with !ackPlaying && ackSentForTurn) -> excludeFromHistory
    const vadSession1 = {
      feedFrame: (_frame: Uint8Array, seq: number) => {
        if (seq === 2 || seq === 20) {
          return [{ type: "speech_confirm" as const, seq, startSeq: Math.max(0, seq - 2) }];
        }
        if (seq === 10) {
          return [{ type: "speech_end" as const, seq, t0Seq: 8, vadEndMs: 576 }];
        }
        return [];
      },
      reset: () => {},
      close: async () => {},
    };

    const turnStore1 = new InMemoryTurnStore();
    const rt1 = new SessionRuntime({
      sessionId: "sess-thinking-row8",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: { name: "sync-vad-1", open: async () => vadSession1 },
      sttAdapter: new FakeSttAdapter({
        scheduler,
        turns: [{ text: "check order", latencyMs: 5 }],
      }),
      llmAdapters: [
        new FakeLlmAdapter({
          scheduler,
          responses: [
            {
              kind: "tool_call",
              preToolText: "Checking now.",
              calls: [{ id: "c1", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' }],
              latencyMs: 5,
            },
            { kind: "reply", text: "It is 3 PM.", latencyMs: 300 },
          ],
        }),
      ],
      ttsAdapter: new FakeTtsAdapter({
        scheduler,
        turns: [{ durationMs: 40, firstAudioLatencyMs: 2 }],
      }),
      toolExecutor: new FakeToolExecutor({
        scheduler,
        behaviors: { get_order_status: { latencyMs: 150 } },
      }),
      clipSource: new ToneClipSource(config.clips),
      turnStore: turnStore1,
      turnTimer: new TurnTimer(),
      transport: {
        sendJson: (ev) => sentJson.push(ev),
        sendBinary: () => {},
        close: () => {},
        getBufferedAmount: () => 0,
      },
    });

    rt1.startSession("UTC", 1);
    await flushMicrotasks();

    const frame = new Uint8Array(640);
    for (let i = 0; i <= 10; i += 1) {
      clock.advance(20);
      rt1.handleMicFrame(frame);
    }
    // Advance 100 ms so ack finishes (40 ms + 20 ms grace -> ackPlaying=false) while follow-up LLM (300 ms) is still pending.
    await advanceVirtual(scheduler, 100);
    expect(rt1.state.state).toBe("THINKING");
    expect(rt1.state.ackPlaying).toBe(false);
    expect(rt1.state.ackSentForTurn).toBe(true);

    for (let i = 11; i <= 20; i += 1) {
      clock.advance(20);
      rt1.handleMicFrame(frame);
    }
    await flushMicrotasks();

    expect(rt1.state.state).toBe("LISTENING");
    expect(turnStore1.metrics[0]?.outcome).toBe("aborted");
    expect(turnStore1.getLlmHistory()).toEqual([]);
    expect(sentJson.some((e) => e.type === "error")).toBe(false);
    rt1.close();

    // Part 2: END_CALL while reply TTS_DONE is deferred in pendingTtsDone behind long ack
    const vadSession2 = {
      feedFrame: (_frame: Uint8Array, seq: number) => {
        if (seq === 2) {
          return [{ type: "speech_confirm" as const, seq, startSeq: Math.max(0, seq - 2) }];
        }
        if (seq === 10) {
          return [{ type: "speech_end" as const, seq, t0Seq: 8, vadEndMs: 576 }];
        }
        return [];
      },
      reset: () => {},
      close: async () => {},
    };
    const rt2 = new SessionRuntime({
      sessionId: "sess-endcall-pending-tts",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: { name: "sync-vad-2", open: async () => vadSession2 },
      sttAdapter: new FakeSttAdapter({
        scheduler,
        turns: [{ text: "check order", latencyMs: 5 }],
      }),
      llmAdapters: [
        new FakeLlmAdapter({
          scheduler,
          responses: [
            {
              kind: "tool_call",
              preToolText: "Checking now.",
              calls: [{ id: "c1", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' }],
              latencyMs: 5,
            },
            { kind: "reply", text: "It is 3 PM.", latencyMs: 5 },
          ],
        }),
      ],
      ttsAdapter: new FakeTtsAdapter({
        scheduler,
        turns: [
          { durationMs: 600, firstAudioLatencyMs: 2 },
          { durationMs: 80, firstAudioLatencyMs: 2 },
        ],
      }),
      toolExecutor: new FakeToolExecutor({
        scheduler,
        behaviors: { get_order_status: { latencyMs: 5 } },
      }),
      clipSource: new ToneClipSource(config.clips),
      turnStore: new InMemoryTurnStore(),
      turnTimer: new TurnTimer(),
      transport: {
        sendJson: () => {},
        sendBinary: () => {},
        close: () => {},
        getBufferedAmount: () => 0,
      },
      createAudioSink: (cb) =>
        new MockSink(cb, clock, {
          sendJson: () => {},
          sendBinary: () => {},
          close: () => {},
        }),
    });

    rt2.startSession("UTC", 1);
    await flushMicrotasks();
    for (let i = 0; i <= 10; i += 1) {
      clock.advance(20);
      rt2.handleMicFrame(frame);
    }
    await advanceVirtual(scheduler, 40);
    expect(rt2.state.state).toBe("THINKING");
    rt2.handleEndCall();
    expect(rt2.isClosed).toBe(true);
    expect(scheduler.liveCount).toBe(0);
  });

  it("wires PreRollRing burst, streaming G16b + G17 spoken-form, and VOICED_AFTER_REF", async () => {
    const clock = new VirtualClock(1000);
    const scheduler = new VirtualTimerScheduler(clock);
    const { logger } = createTestLogger();
    const config = {
      ...DEFAULT_SESSION_CONFIG,
      llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!],
    };

    const sttTurns = [
      { text: "check order 1042", latencyMs: 5 },
      { text: "keep talking", latencyMs: 5 },
    ];
    const startedSttTurns: number[] = [];
    const pushedAudioCountByOpenTurn: number[] = [];

    const sttAdapter = new FakeSttAdapter({ scheduler, turns: sttTurns });
    const wrappedStt = {
      name: "fake-stt-spy",
      capabilities: sttAdapter.capabilities,
      open: async (cfg: Parameters<typeof sttAdapter.open>[0]) => {
        const inner = await sttAdapter.open(cfg);
        return {
          get events() {
            return inner.events;
          },
          startTurn: (turnId: number) => {
            startedSttTurns.push(turnId);
            pushedAudioCountByOpenTurn.push(0);
            inner.startTurn(turnId);
          },
          push: (pcm: Uint8Array) => {
            if (pushedAudioCountByOpenTurn.length > 0) {
              pushedAudioCountByOpenTurn[pushedAudioCountByOpenTurn.length - 1]! += 1;
            }
            inner.push(pcm);
          },
          keepAlive: () => inner.keepAlive(),
          finalize: (turnId: number) => inner.finalize(turnId),
          close: () => inner.close(),
        };
      },
    };

    // Custom LlmAdapter streaming two sentences with order ID 1042 (triggers G16b + G17)
    const streamingLlm: import("../adapters/types.js").LlmAdapter = {
      name: "groq",
      model: "qwen/qwen3.8-27b",
      async *stream(_msgs, _tools, signal) {
        if (signal.aborted) {
          yield { type: "done", finishReason: "abort" };
          return;
        }
        yield { type: "token", text: "Your order 1042 has shipped. " };
        yield { type: "token", text: "It arrives tomorrow." };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const sentJson: ServerJsonEvent[] = [];
    const ttsAdapter = new FakeTtsAdapter({
      scheduler,
      turns: [
        { durationMs: 60, firstAudioLatencyMs: 5 },
        { durationMs: 60, firstAudioLatencyMs: 5 },
      ],
    });
    const turnStore = new InMemoryTurnStore();
    const runtime = new SessionRuntime({
      sessionId: "sess-5b-wire",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: new FakeVadAdapter({
        labels: [
          { index: 1, startMs: 200, endMs: 500, text: "first" },
          { index: 2, startMs: 1120, endMs: 2200, text: "overlap continuing past playback" },
        ],
      }),
      sttAdapter: wrappedStt,
      llmAdapters: [streamingLlm],
      ttsAdapter,
      toolExecutor: new FakeToolExecutor({ scheduler }),
      clipSource: new ToneClipSource(config.clips),
      turnStore,
      turnTimer: new TurnTimer(),
      transport: {
        sendJson: (ev) => sentJson.push(ev),
        sendBinary: () => {},
        close: () => {},
        getBufferedAmount: () => 0,
      },
    });

    runtime.startSession("Asia/Kolkata", 1);
    await flushMicrotasks();

    const frame = new Uint8Array(640);
    // Feed 0..1080 ms -> Label 1 confirms at 450ms (preroll bursts start-100ms..confirm) & ends at 1050ms
    for (let i = 0; i <= 54; i += 1) {
      clock.advance(20);
      runtime.handleMicFrame(frame);
    }
    await advanceVirtual(scheduler, 40);

    expect(startedSttTurns).toContain(1);
    expect(pushedAudioCountByOpenTurn[0]!).toBeGreaterThanOrEqual(6);
    // Display caption retains raw "1042", while TTS receives spoken "1 0 4 2"
    expect(
      sentJson.some(
        (e) =>
          e.type === "agent_text" &&
          e.text === "Your order 1042 has shipped.",
      ),
    ).toBe(true);
    expect(ttsAdapter.sessions[0]!.pushedTexts).toContain(
      "Your order 1 0 4 2 has shipped.",
    );

    // Feed up to 1400 ms so Label 2 confirms DURING SPEAKING before PLAYBACK_DONE
    for (let i = 0; i < 16; i += 1) {
      clock.advance(20);
      runtime.handleMicFrame(frame);
    }
    await flushMicrotasks();
    runtime.handlePlaybackDone(runtime.state.activeTurnId!, 100);
    expect(runtime.state.echoSuspect).toBe(true);

    // Feed >= 250 ms of continuous speech -> VOICED_AFTER_REF clears echoSuspect
    for (let i = 0; i < 14; i += 1) {
      clock.advance(20);
      runtime.handleMicFrame(frame);
    }
    await flushMicrotasks();
    expect(runtime.state.echoSuspect).toBe(false);

    runtime.close();
    expect(scheduler.liveCount).toBe(0);
  });

  it("tests all J1.2 llm_empty candidates and logs content/reasoning/tool/finish/model/reqGen fields", async () => {
    const clock = new VirtualClock(1000);
    const scheduler = new VirtualTimerScheduler(clock);
    const { logger, entries } = createTestLogger();
    const config = {
      ...DEFAULT_SESSION_CONFIG,
      llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!],
    };

    const scriptedStreams: Array<() => AsyncIterable<import("../adapters/types.js").LlmStreamEvent> & {
      getDiagnostics?: () => {
        readonly contentChars: number;
        readonly reasoningChars: number;
        readonly toolCallCount: number;
        readonly finishReason: string | null;
      };
    }> = [
      // Candidate 1: reasoning-only response -> llm_empty
      () => ({
        async *[Symbol.asyncIterator]() {
          yield { type: "done", finishReason: "length" };
        },
        getDiagnostics: () => ({
          contentChars: 0,
          reasoningChars: 180,
          toolCallCount: 0,
          finishReason: "length",
        }),
      }),
      // Candidate 2: <think> filter removes all content -> llm_empty
      () => ({
        async *[Symbol.asyncIterator]() {
          yield { type: "done", finishReason: "stop" };
        },
        getDiagnostics: () => ({
          contentChars: 42,
          reasoningChars: 0,
          toolCallCount: 0,
          finishReason: "stop",
        }),
      }),
      // Candidate 3 & 4 & 5: tool_call with no content + finishReason="tool_calls" -> executes tool, no llm_empty
      () => ({
        async *[Symbol.asyncIterator]() {
          yield {
            type: "tool_call",
            id: "tc-no-text",
            name: "get_order_status",
            argumentsJson: '{"order_id":"1042"}',
          };
          yield { type: "done", finishReason: "tool_calls" };
        },
      }),
      // Follow-up reply for candidate 3/4/5
      () => ({
        async *[Symbol.asyncIterator]() {
          yield { type: "token", text: "It is 3 PM." };
          yield { type: "done", finishReason: "stop" };
        },
      }),
      // Candidate 5 edge: finishReason="tool_calls" with 0 tool_calls -> llm_empty
      () => ({
        async *[Symbol.asyncIterator]() {
          yield { type: "done", finishReason: "tool_calls" };
        },
        getDiagnostics: () => ({
          contentChars: 0,
          reasoningChars: 12,
          toolCallCount: 0,
          finishReason: "tool_calls",
        }),
      }),
    ];

    const customLlm: import("../adapters/types.js").LlmAdapter = {
      name: "groq",
      model: "qwen/qwen3.8-27b",
      stream: () => scriptedStreams.shift()!(),
    };

    const labels = [
      { index: 1, startMs: 100, endMs: 300, text: "u1" },
      { index: 2, startMs: 2500, endMs: 2700, text: "u2" },
      { index: 3, startMs: 5000, endMs: 5200, text: "u3" },
      { index: 4, startMs: 7500, endMs: 7700, text: "u4" },
    ];
    const sentJson: ServerJsonEvent[] = [];
    const transport: SessionTransport = {
      sendJson: (ev) => sentJson.push(ev),
      sendBinary: () => {},
      close: () => {},
      getBufferedAmount: () => 0,
    };
    const runtime = new SessionRuntime({
      sessionId: "sess-j12-candidates",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: new FakeVadAdapter({ labels }),
      sttAdapter: new FakeSttAdapter({
        scheduler,
        turns: [
          { text: "turn 1", latencyMs: 5 },
          { text: "turn 2", latencyMs: 5 },
          { text: "turn 3", latencyMs: 5 },
          { text: "turn 4", latencyMs: 5 },
        ],
      }),
      llmAdapters: [customLlm],
      ttsAdapter: new FakeTtsAdapter({
        scheduler,
        turns: [{ durationMs: 40, firstAudioLatencyMs: 5 }],
      }),
      toolExecutor: new FakeToolExecutor({ scheduler, defaultLatencyMs: 5 }),
      clipSource: new ToneClipSource(config.clips),
      turnStore: new InMemoryTurnStore(),
      turnTimer: new TurnTimer(),
      transport,
      createAudioSink: (cb) => new MockSink(cb, clock, transport),
    });

    runtime.startSession("UTC", 1);
    await flushMicrotasks();

    const frame = new Uint8Array(640);
    const runUtterance = async (startSeq: number, endSeq: number) => {
      for (let seq = startSeq; seq <= endSeq; seq += 1) {
        clock.advance(20);
        runtime.handleMicFrame(frame);
      }
      await advanceVirtual(scheduler, 150);
      expect(runtime.state.state).toBe("SPEAKING");
      runtime.handlePlaybackDone(runtime.state.activeTurnId!, 100);
      await flushMicrotasks();
    };

    // Utterances 1..4 span 0..400 ms, 2400..2900 ms, 4900..5400 ms, 7400..7900 ms
    await runUtterance(0, 46); // ~940 ms (past label 1 end + 576 ms)
    for (let s = 47; s < 120; s += 1) {
      clock.advance(20);
      runtime.handleMicFrame(frame);
    }
    await runUtterance(120, 166);
    for (let s = 167; s < 245; s += 1) {
      clock.advance(20);
      runtime.handleMicFrame(frame);
    }
    await runUtterance(245, 291);
    for (let s = 292; s < 370; s += 1) {
      clock.advance(20);
      runtime.handleMicFrame(frame);
    }
    await runUtterance(370, 416);

    const llmEmptyLogs = entries
      .filter((e) => e.msg === "llm_empty")
      .map((e) => e.obj as Record<string, unknown>);

    expect(llmEmptyLogs).toHaveLength(3);
    expect(llmEmptyLogs[0]).toMatchObject({
      event: "llm_empty",
      contentChars: 0,
      reasoningChars: 180,
      toolCallCount: 0,
      finishReason: "length",
      model: "qwen/qwen3.8-27b",
      reqGen: 1,
    });
    expect(llmEmptyLogs[1]).toMatchObject({
      event: "llm_empty",
      contentChars: 42,
      reasoningChars: 0,
      toolCallCount: 0,
      finishReason: "stop",
      model: "qwen/qwen3.8-27b",
      reqGen: 3,
    });
    expect(llmEmptyLogs[2]).toMatchObject({
      event: "llm_empty",
      contentChars: 0,
      reasoningChars: 12,
      toolCallCount: 0,
      finishReason: "tool_calls",
      model: "qwen/qwen3.8-27b",
      reqGen: 7,
    });
    expect(
      sentJson.some((e) => e.type === "agent_text" && e.text === "It is 3 PM."),
    ).toBe(true);

    runtime.close();
    expect(scheduler.liveCount).toBe(0);
  });

  it("bursts preroll from start-100ms, fires VOICED_AFTER_REF only at >=250ms, and sends spoken model ack via speak_ack_text (J4)", async () => {
    const clock = new VirtualClock(1000);
    const scheduler = new VirtualTimerScheduler(clock);
    const { logger } = createTestLogger();
    const config = {
      ...DEFAULT_SESSION_CONFIG,
      wsRttCapMs: 0,
      llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!],
    };

    const pushedSeqs: number[] = [];
    const baseStt = new FakeSttAdapter({
      scheduler,
      turns: [
        { text: "check order 1042", latencyMs: 5 },
        { text: "real user speech", latencyMs: 5 },
      ],
    });
    const spyStt = {
      name: "spy-stt",
      capabilities: baseStt.capabilities,
      open: async (cfg: Parameters<typeof baseStt.open>[0]) => {
        const inner = await baseStt.open(cfg);
        return {
          get events() {
            return inner.events;
          },
          startTurn: (turnId: number) => inner.startTurn(turnId),
          push: (pcm: Uint8Array) => {
            pushedSeqs.push(pcm[0]!);
            inner.push(pcm);
          },
          keepAlive: () => inner.keepAlive(),
          finalize: (turnId: number) => inner.finalize(turnId),
          close: () => inner.close(),
        };
      },
    };

    const ttsAdapter = new FakeTtsAdapter({
      scheduler,
      turns: [
        { durationMs: 80, firstAudioLatencyMs: 5 },
        { durationMs: 80, firstAudioLatencyMs: 5 },
      ],
    });
    const llm = new FakeLlmAdapter({
      scheduler,
      responses: [
        {
          kind: "tool_call",
          preToolText: "Checking order 1042.",
          calls: [
            {
              id: "tc-ack",
              name: "get_order_status",
              argumentsJson: '{"order_id":"1042"}',
            },
          ],
          latencyMs: 5,
        },
        { kind: "reply", text: "Order 1042 is in transit.", latencyMs: 5 },
      ],
    });

    const sentJson: ServerJsonEvent[] = [];
    const transport: SessionTransport = {
      sendJson: (ev) => sentJson.push(ev),
      sendBinary: () => {},
      close: () => {},
      getBufferedAmount: () => 0,
    };

    const runtime = new SessionRuntime({
      sessionId: "sess-j4-runtime",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: new FakeVadAdapter({
        labels: [
          // startSeq = 10 -> start - 100 ms = seq 5; confirmSeq = 23; endSeq = 49
          { index: 1, startMs: 200, endMs: 400, text: "turn 1" },
          // starts during SPEAKING before PLAYBACK_DONE
          { index: 2, startMs: 1120, endMs: 2400, text: "overlap" },
        ],
      }),
      sttAdapter: spyStt,
      llmAdapters: [llm],
      ttsAdapter,
      toolExecutor: new FakeToolExecutor({ scheduler, defaultLatencyMs: 5 }),
      clipSource: new ToneClipSource(config.clips),
      turnStore: new InMemoryTurnStore(),
      turnTimer: new TurnTimer(),
      transport,
      createAudioSink: (cb) => new MockSink(cb, clock, transport),
    });

    runtime.startSession("UTC", 1);
    await flushMicrotasks();

    // Feed 52 frames tagged with seq byte (0..51) -> turn 1 confirms at seq 23, ends at seq 49
    for (let seq = 0; seq <= 51; seq += 1) {
      const tagged = new Uint8Array(640);
      tagged[0] = seq;
      clock.advance(20);
      runtime.handleMicFrame(tagged);
    }

    // Confirm preroll burst started at startSeq - 5 = 5 (skipping 0..4)
    expect(pushedSeqs[0]).toBe(5);

    await advanceVirtual(scheduler, 60);
    // speak_ack_text sent spoken model ack ("Checking order 1 0 4 2.") to TTS before reply
    expect(ttsAdapter.sessions[0]!.pushedTexts[0]).toBe(
      "Checking order 1 0 4 2.",
    );

    // Feed up to seq 70 (1400 ms) so label 2 confirms during SPEAKING
    for (let seq = 52; seq <= 70; seq += 1) {
      const tagged = new Uint8Array(640);
      tagged[0] = seq;
      clock.advance(20);
      runtime.handleMicFrame(tagged);
    }
    await flushMicrotasks();
    expect(runtime.state.state).toBe("SPEAKING");
    runtime.handlePlaybackDone(runtime.state.activeTurnId!, 100);
    expect(runtime.state.echoSuspect).toBe(true);

    // 12 frames = 240 ms (< 250 ms) -> VOICED_AFTER_REF must NOT fire yet
    for (let i = 0; i < 12; i += 1) {
      const tagged = new Uint8Array(640);
      tagged[0] = 71 + i;
      clock.advance(20);
      runtime.handleMicFrame(tagged);
    }
    await flushMicrotasks();
    expect(runtime.state.echoSuspect).toBe(true);

    // 1 more frame = 260 ms (>= 250 ms) -> VOICED_AFTER_REF fires and clears echoSuspect
    const triggerFrame = new Uint8Array(640);
    triggerFrame[0] = 83;
    clock.advance(20);
    runtime.handleMicFrame(triggerFrame);
    await flushMicrotasks();
    expect(runtime.state.echoSuspect).toBe(false);

    runtime.close();
    expect(scheduler.liveCount).toBe(0);
  });

  it("sends turn-2 history with the turn-1 tool exchange before its heardCaptionText message per DESIGN 7.4 (G25)", async () => {
    const clock = new VirtualClock(1000);
    const scheduler = new VirtualTimerScheduler(clock);
    const { logger } = createTestLogger();
    const config = {
      ...DEFAULT_SESSION_CONFIG,
      wsRttCapMs: 0,
      llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!],
    };

    const llm = new FakeLlmAdapter({
      scheduler,
      responses: [
        {
          kind: "tool_call",
          preToolText: "",
          calls: [
            {
              id: "tc-1",
              name: "get_order_status",
              argumentsJson: '{"order_id":"1042"}',
            },
          ],
          latencyMs: 5,
        },
        {
          kind: "reply",
          text: "Order 1042 is in transit.",
          latencyMs: 5,
        },
        {
          kind: "reply",
          text: "It is 3 PM.",
          latencyMs: 5,
        },
      ],
    });

    const sentJson: ServerJsonEvent[] = [];
    const transport: SessionTransport = {
      sendJson: (ev) => sentJson.push(ev),
      sendBinary: () => {},
      close: () => {},
      getBufferedAmount: () => 0,
    };

    const runtime = new SessionRuntime({
      sessionId: "sess-g25-history",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: new FakeVadAdapter({
        labels: [
          { index: 1, startMs: 100, endMs: 300, text: "order" },
          { index: 2, startMs: 1200, endMs: 1400, text: "time" },
        ],
      }),
      sttAdapter: new FakeSttAdapter({
        scheduler,
        turns: [
          { text: "What's the status of order 1042?", latencyMs: 5 },
          { text: "What time is it right now?", latencyMs: 5 },
        ],
      }),
      llmAdapters: [llm],
      ttsAdapter: new FakeTtsAdapter({
        scheduler,
        turns: [
          { durationMs: 40, firstAudioLatencyMs: 5 },
          { durationMs: 40, firstAudioLatencyMs: 5 },
        ],
      }),
      toolExecutor: new FakeToolExecutor({ scheduler, defaultLatencyMs: 5 }),
      clipSource: new ToneClipSource(config.clips),
      turnStore: new InMemoryTurnStore(),
      turnTimer: new TurnTimer(),
      transport,
      createAudioSink: (cb) => new MockSink(cb, clock, transport),
    });

    runtime.startSession("UTC", 1);
    await flushMicrotasks();

    const frame = new Uint8Array(640);
    // Turn 1: frames 0..46 (940 ms)
    for (let seq = 0; seq <= 46; seq += 1) {
      clock.advance(20);
      runtime.handleMicFrame(frame);
    }
    await advanceVirtual(scheduler, 150);
    expect(runtime.state.state).toBe("SPEAKING");
    runtime.handlePlaybackDone(runtime.state.activeTurnId!, 100);
    await flushMicrotasks();

    // Silence gap + Turn 2: frames 47..101 (up to 2040 ms)
    for (let seq = 47; seq <= 101; seq += 1) {
      clock.advance(20);
      runtime.handleMicFrame(frame);
    }
    await advanceVirtual(scheduler, 150);
    expect(runtime.state.state).toBe("SPEAKING");

    // Requests: [0]=T1 req1, [1]=T1 follow-up, [2]=T2 req1
    expect(llm.recordedCalls).toHaveLength(3);
    const turn1FollowUp = llm.recordedCalls[1]!;
    expect(turn1FollowUp.messages.some((m) => m.role === "tool")).toBe(true);
    expect(
      turn1FollowUp.messages.some(
        (m) => m.role === "assistant" && (m.tool_calls?.length ?? 0) > 0,
      ),
    ).toBe(true);

    const turn1ToolMsg = turn1FollowUp.messages.find((m) => m.role === "tool");
    expect(turn1ToolMsg?.tool_call_id).toBe("tc-1");
    const turn1ToolResultJson = turn1ToolMsg!.content;
    expect(turn1ToolResultJson).not.toBeNull();

    const turn2Call = llm.recordedCalls[2]!;
    expect(turn2Call.tools.map((t) => t.name)).toEqual([
      "get_order_status",
    ]);
    // G25: [system, user, assistant(tool_calls), tool, assistant(heardCaptionText), user].
    expect(turn2Call.messages).toEqual([
      {
        role: "system",
        content: buildSystemPromptWithTime(
          DEFAULT_SYSTEM_PROMPT,
          "UTC",
          clock.wallNow(),
          ["1042"],
        ),
      },
      { role: "user", content: "What's the status of order 1042?" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "tc-1",
            name: "get_order_status",
            argumentsJson: '{"order_id":"1042"}',
          },
        ],
      },
      { role: "tool", tool_call_id: "tc-1", content: turn1ToolResultJson },
      { role: "assistant", content: "Order 1042 is in transit." },
      { role: "user", content: "What time is it right now?" },
    ]);
    expect(turn2Call.messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "assistant",
      "user",
    ]);

    runtime.close();
    expect(scheduler.liveCount).toBe(0);
  });

  it("sends one LLM prewarm request per session before session_ready and reuses the socket for chat (O1/O2)", async () => {
    let resolvePendingPrewarm: (() => void) | null = null;
    const { dispatcher, dispatched } = createMockGroqDispatcher({
      onModels(responder) {
        resolvePendingPrewarm = () => responder.json(200, '{"data":[]}');
      },
      onChat(responder) {
        responder.sse([
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "Hello back." }, finish_reason: "stop" }],
          })}\n\ndata: [DONE]\n\n`,
        ]);
      },
    });

    const h1 = createHarness({
      labels: [{ index: 1, startMs: 100, endMs: 300, text: "hi" }],
      sttTurns: [{ text: "Hi there", latencyMs: 5 }],
      ttsTurns: [{ durationMs: 40, firstAudioLatencyMs: 5 }],
      createLlmAdapters: (logger) =>
        makeGroqAdapters(dispatcher, ["qwen/qwen3.8-27b", "openai/gpt-oss-120b"], logger),
    });

    h1.runtime.startSession("UTC", 1);
    await flushMicrotasks();

    // session_ready waits until GET /openai/v1/models finishes
    expect(dispatched).toEqual([
      { origin: "https://mock.groq.local", path: "/openai/v1/models", method: "GET" },
    ]);
    expect(h1.sentJson).toEqual([]);
    expect(h1.runtime.state.state).toBe("IDLE");

    resolvePendingPrewarm!();
    await vi.waitFor(() => expect(h1.runtime.state.state).toBe("LISTENING"), {
      timeout: 2000,
    });
    await flushMicrotasks();

    expect(h1.sentJson.map((e) => e.type)).toEqual(["session_ready", "state"]);
    expect(h1.runtime.state.state).toBe("LISTENING");
    expect(h1.entries.find((e) => e.msg === "llm_prewarm")?.obj).toMatchObject({
      event: "llm_prewarm",
      connection: "new",
      alpn: "h2",
      status: 200,
    });

    feedMicFrames(h1);
    await advanceVirtual(h1.scheduler, 20);
    await vi.waitFor(
      () =>
        expect(
          h1.entries.some((e) => e.msg === "llm_request_summary"),
        ).toBe(true),
      { timeout: 2000 },
    );
    await advanceVirtual(h1.scheduler, 100);
    await vi.waitFor(() => expect(h1.runtime.state.state).toBe("SPEAKING"), {
      timeout: 2000,
    });
    expect(h1.runtime.state.state).toBe("SPEAKING");
    expect(dispatched.map((d) => `${String(d.method)} ${String(d.path)}`)).toEqual([
      "GET /openai/v1/models",
      "POST /openai/v1/chat/completions",
    ]);
    expect(h1.entries.find((e) => e.msg === "llm_request_summary")?.obj).toMatchObject({
      connection: "reused",
      alpn: "h2",
    });
    h1.runtime.close();

    // Second session sends one prewarm request before its session_ready too
    const h2 = createHarness({
      createLlmAdapters: (logger) =>
        makeGroqAdapters(dispatcher, ["qwen/qwen3.8-27b"], logger),
    });
    h2.runtime.startSession("UTC", 1);
    await flushMicrotasks();
    resolvePendingPrewarm!();
    await vi.waitFor(() => expect(h2.sentJson.length).toBeGreaterThanOrEqual(1), {
      timeout: 2000,
    });
    await flushMicrotasks();

    expect(h2.sentJson[0]).toMatchObject({ type: "session_ready" });
    expect(dispatched.map((d) => `${String(d.method)} ${String(d.path)}`)).toEqual([
      "GET /openai/v1/models",
      "POST /openai/v1/chat/completions",
      "GET /openai/v1/models",
    ]);
    expect(h2.entries.find((e) => e.msg === "llm_prewarm")?.obj).toMatchObject({
      connection: "reused",
      alpn: "h2",
      status: 200,
    });
    h2.runtime.close();
  });

  it("ends the call with call_ended(internal_error) and 0 audio frames after two LLM prewarm failures (O1/O2)", async () => {
    const { dispatcher, dispatched } = createMockGroqDispatcher({
      onModels(responder) {
        responder.json(500, '{"error":{"message":"down"}}');
      },
    });
    const h = createHarness({
      createLlmAdapters: (logger) =>
        makeGroqAdapters(dispatcher, ["qwen/qwen3.8-27b"], logger),
    });

    h.runtime.startSession("UTC", 1);
    await vi.waitFor(
      () => expect(h.sentJson.map((e) => e.type)).toEqual(["error", "state", "call_ended"]),
      { timeout: 2000 },
    );
    await flushMicrotasks();

    expect(dispatched.map((d) => `${String(d.method)} ${String(d.path)}`)).toEqual([
      "GET /openai/v1/models",
      "GET /openai/v1/models",
    ]);
    expect(h.sentJson.map((e) => e.type)).toEqual(["error", "state", "call_ended"]);
    expect(h.sentJson[0]).toMatchObject({
      type: "error",
      code: "internal_error",
      stage: "llm",
      recoverable: false,
    });
    expect(h.sentJson[1]).toEqual({ type: "state", state: "ENDED" });
    expect(h.sentJson[2]).toEqual({ type: "call_ended", reason: "internal_error" });
    expect(h.sentBinary).toHaveLength(0);
    expect(h.closedWith).toEqual([{ code: 1011, reason: "internal_error" }]);
    expect(h.vadAdapter.sessions.every((s) => s.closed)).toBe(true);
    expect(h.sttAdapter.sessions.every((s) => s.closed)).toBe(true);
    expect(h.ttsAdapter.sessions.every((s) => s.closed)).toBe(true);
    expect(h.scheduler.liveCount).toBe(0);
  });

  it("retries a failed LLM prewarm once and emits session_ready when attempt 2 succeeds (O1/O2)", async () => {
    const { dispatcher, dispatched } = createMockGroqDispatcher({
      onModels(responder, callIndex) {
        if (callIndex === 1) {
          responder.json(500, '{"error":{"message":"transient"}}');
        } else {
          responder.json(200, '{"data":[]}');
        }
      },
    });
    const h = createHarness({
      createLlmAdapters: (logger) =>
        makeGroqAdapters(dispatcher, ["qwen/qwen3.8-27b"], logger),
    });

    h.runtime.startSession("UTC", 1);
    await vi.waitFor(() => expect(h.runtime.state.state).toBe("LISTENING"), {
      timeout: 2000,
    });
    await flushMicrotasks();

    expect(dispatched.map((d) => `${String(d.method)} ${String(d.path)}`)).toEqual([
      "GET /openai/v1/models",
      "GET /openai/v1/models",
    ]);
    expect(
      h.entries.filter((e) => e.level === "warn").map((e) => e.msg),
    ).toEqual(["prewarm_attempt_1_failed"]);
    expect(h.sentJson.map((e) => e.type)).toEqual(["session_ready", "state"]);
    expect(h.runtime.state.state).toBe("LISTENING");
    expect(h.vadAdapter.sessions[0]!.closed).toBe(true);
    expect(h.vadAdapter.sessions[1]!.closed).toBe(false);
    h.runtime.close();
    expect(h.scheduler.liveCount).toBe(0);
  });

  it("records turnId, reqGen, purpose (initial, failover, follow_up, retry), reasoning_chars, content_chars, and completion_time in llm_request_summary (O4)", async () => {
    const { dispatcher } = createMockGroqDispatcher({
      onModels: (r) => r.json(200, '{"data":[]}'),
      onChat(r, callIndex) {
        if (callIndex === 1) {
          r.sse([`event: error\ndata: ${JSON.stringify({ error: { message: "transient" } })}\n\n`]);
          return;
        }
        if (callIndex === 2) {
          r.sse([
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    reasoning: "plan",
                    tool_calls: [{ index: 0, id: "call_o4", function: { name: "get_order_status", arguments: '{"order_id":"1042"}' } }],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              x_groq: { usage: { prompt_tokens: 20, completion_tokens: 5, completion_time: 0.042 } },
            })}\n\ndata: [DONE]\n\n`,
          ]);
          return;
        }
        r.sse([
          `data: ${JSON.stringify({
            choices: [{ delta: { reasoning: "think", content: "Shipped." }, finish_reason: "stop" }],
            x_groq: { usage: { prompt_tokens: 30, completion_tokens: 4, completion_time: 0.088 } },
          })}\n\ndata: [DONE]\n\n`,
        ]);
      },
    });

    const h = createHarness({
      config: { ...DEFAULT_SESSION_CONFIG, llmModels: DEFAULT_SESSION_CONFIG.llmModels.slice(0, 2) },
      labels: [{ index: 1, startMs: 100, endMs: 300, text: "order" }],
      sttTurns: [{ text: "Order 1042?", latencyMs: 5 }],
      ttsTurns: [{ durationMs: 40, firstAudioLatencyMs: 5 }],
      toolDefaultLatencyMs: 5,
      createLlmAdapters: (logger) =>
        makeGroqAdapters(dispatcher, ["qwen/qwen3.8-27b", "openai/gpt-oss-120b"], logger),
    });

    h.runtime.startSession("UTC", 1);
    await vi.waitFor(() => expect(h.runtime.state.state).toBe("LISTENING"), {
      timeout: 2000,
    });
    await flushMicrotasks();

    feedMicFrames(h);
    await advanceVirtual(h.scheduler, 30);
    await vi.waitFor(
      () =>
        expect(
          h.entries.filter((e) => e.msg === "llm_request_summary"),
        ).toHaveLength(2),
      { timeout: 2000 },
    );
    await advanceVirtual(h.scheduler, 30);
    await vi.waitFor(
      () =>
        expect(
          h.entries.filter((e) => e.msg === "llm_request_summary"),
        ).toHaveLength(3),
      { timeout: 2000 },
    );
    await advanceVirtual(h.scheduler, 100);
    await advanceVirtual(h.scheduler, 100);

    const summaries = h.entries
      .filter((e) => e.msg === "llm_request_summary")
      .map((e) => e.obj as Record<string, unknown>);
    expect(summaries).toHaveLength(3);
    expect(summaries[0]).toMatchObject({ turnId: 1, reqGen: 1, purpose: "initial", reasoning_chars: 0, content_chars: 0, completion_time: null });
    expect(summaries[1]).toMatchObject({ turnId: 1, reqGen: 2, purpose: "failover", reasoning_chars: 4, content_chars: 0, completion_time: 0.042 });
    expect(summaries[2]).toMatchObject({ turnId: 1, reqGen: 3, purpose: "follow_up", reasoning_chars: 5, content_chars: 8, completion_time: 0.088 });
    h.runtime.close();

    // Verify "retry" purpose on same-model tool_use_failed retry
    let resolveHeldChat: (() => void) | null = null;
    const retryMock = createMockGroqDispatcher({
      onModels: (r) => r.json(200, '{"data":[]}'),
      onChat(r, callIndex) {
        if (callIndex === 1) {
          resolveHeldChat = () => r.sse(["data: [DONE]\n\n"]);
          return;
        }
        r.sse([
          `data: ${JSON.stringify({
            choices: [{ delta: { reasoning: "ok", content: "Retried." }, finish_reason: "stop" }],
            x_groq: { usage: { prompt_tokens: 10, completion_tokens: 2, completion_time: 0.019 } },
          })}\n\ndata: [DONE]\n\n`,
        ]);
      },
    });

    const hr = createHarness({
      singleModel: true,
      labels: [{ index: 1, startMs: 100, endMs: 300, text: "order" }],
      sttTurns: [{ text: "Retry?", latencyMs: 5 }],
      ttsTurns: [{ durationMs: 40, firstAudioLatencyMs: 5 }],
      createLlmAdapters: (logger) => makeGroqAdapters(retryMock.dispatcher, ["qwen/qwen3.8-27b"], logger),
    });

    hr.runtime.startSession("UTC", 1);
    await vi.waitFor(() => expect(hr.runtime.state.state).toBe("LISTENING"), {
      timeout: 2000,
    });
    await flushMicrotasks();
    feedMicFrames(hr);
    await advanceVirtual(hr.scheduler, 20);
    await vi.waitFor(() => expect(resolveHeldChat).not.toBeNull(), {
      timeout: 2000,
    });
    expect(resolveHeldChat).not.toBeNull();

    hr.runtime.enqueue({
      type: "STAGE_ERROR",
      at: hr.clock.now(),
      turnId: 1,
      reqGen: 1,
      stage: "llm",
      code: "llm_tool_use_failed",
      message: "bad tool call",
      recoverable: true,
      preFirstToken: false,
    });
    await flushMicrotasks();
    await advanceVirtual(hr.scheduler, 100);
    await vi.waitFor(
      () =>
        expect(
          hr.entries
            .filter((e) => e.msg === "llm_request_summary")
            .some((e) => (e.obj as Record<string, unknown>).reqGen === 2),
        ).toBe(true),
      { timeout: 2000 },
    );
    resolveHeldChat!();
    await flushMicrotasks();

    const retrySummaries = hr.entries
      .filter((e) => e.msg === "llm_request_summary")
      .map((e) => e.obj as Record<string, unknown>);
    expect(retrySummaries).toHaveLength(1);
    const retrySummary = retrySummaries.find((o) => o.reqGen === 2);
    expect(retrySummary).toMatchObject({
      turnId: 1,
      reqGen: 2,
      purpose: "retry",
      reasoning_chars: 2,
      content_chars: 8,
      completion_time: 0.019,
    });
    hr.runtime.close();
    expect(h.scheduler.liveCount).toBe(0);
    expect(hr.scheduler.liveCount).toBe(0);
  });

  it("injects Current local time into system prompt at each LLM request including follow-up requests (G19)", async () => {
    const fixedWallBaseMs = Date.UTC(2026, 11, 3, 9, 45, 0); // 3:15 PM Asia/Kolkata
    const clock = new VirtualClock(0, fixedWallBaseMs);
    const scheduler = new VirtualTimerScheduler(clock);
    const { logger } = createTestLogger();
    const llm = new FakeLlmAdapter({
      scheduler,
      responses: [
        {
          kind: "tool_call",
          preToolText: "",
          calls: [
            {
              id: "c-order",
              name: "get_order_status",
              argumentsJson: '{"order_id":"1042"}',
            },
          ],
          latencyMs: 5,
        },
        {
          kind: "reply",
          text: "Your order 1042 is in transit.",
          latencyMs: 5,
        },
      ],
    });
    const config = {
      ...DEFAULT_SESSION_CONFIG,
      toolMs: 120_000,
      llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!],
    };
    const runtime = new SessionRuntime({
      sessionId: "sess-g19-time-injection",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: new FakeVadAdapter({
        labels: [{ index: 1, startMs: 100, endMs: 300, text: "order" }],
      }),
      sttAdapter: new FakeSttAdapter({
        scheduler,
        turns: [{ text: "Check order 1042", latencyMs: 5 }],
      }),
      llmAdapters: [llm],
      ttsAdapter: new FakeTtsAdapter({
        scheduler,
        turns: [{ durationMs: 40, firstAudioLatencyMs: 5 }],
      }),
      toolExecutor: new FakeToolExecutor({
        scheduler,
        behaviors: { get_order_status: { latencyMs: 60_000 } }, // advances wall clock by 1 minute before follow-up
      }),
      clipSource: new ToneClipSource(config.clips),
      turnStore: new InMemoryTurnStore(),
      turnTimer: new TurnTimer(),
      transport: {
        sendJson: () => {},
        sendBinary: () => {},
        close: () => {},
        getBufferedAmount: () => 0,
      },
      createAudioSink: (cb) =>
        new MockSink(cb, clock, {
          sendJson: () => {},
          sendBinary: () => {},
          close: () => {},
        }),
    });

    runtime.startSession("Asia/Kolkata", 1);
    await flushMicrotasks();

    const frame = new Uint8Array(640);
    for (let seq = 0; seq <= 46; seq += 1) {
      clock.advance(20);
      runtime.handleMicFrame(frame);
    }

    await advanceVirtual(scheduler, 60_100);

    expect(llm.recordedCalls).toHaveLength(2);
    const req1System = llm.recordedCalls[0]!.messages[0]!;
    const req2System = llm.recordedCalls[1]!.messages[0]!;
    expect(req1System.role).toBe("system");
    expect(req2System.role).toBe("system");
    expect(req1System.content).toBe(
      `${DEFAULT_SYSTEM_PROMPT}\n\nCurrent local time: Thursday, 3 December 2026, 3:15 PM (Asia/Kolkata).\nOrder numbers mentioned in this call: 1042.`,
    );
    expect(req2System.content).toBe(
      `${DEFAULT_SYSTEM_PROMPT}\n\nCurrent local time: Thursday, 3 December 2026, 3:16 PM (Asia/Kolkata).\nOrder numbers mentioned in this call: 1042.`,
    );

    runtime.close();
    expect(scheduler.liveCount).toBe(0);
  });

  it("forces tool_choice required only when an order id is resolvable and uses auto on follow-ups or ambiguous/missing ids (G21)", async () => {
    const clock = new VirtualClock(1000);
    const scheduler = new VirtualTimerScheduler(clock);
    const { logger } = createTestLogger();

    const llm = new FakeLlmAdapter({
      scheduler,
      responses: [
        // Turn 1: non-order -> auto
        {
          kind: "reply",
          text: "It is 3:15 PM right now.",
          latencyMs: 5,
        },
        // Turn 2 (a): order intent, no id, 0 known ids -> auto (asks for order number)
        {
          kind: "reply",
          text: "Could you share your order number?",
          latencyMs: 5,
        },
        // Turn 3 (b): order intent with id in text ("order 1042") -> required; (e) follow-up -> auto
        {
          kind: "tool_call",
          preToolText: "",
          calls: [
            {
              id: "tc-g21-1",
              name: "get_order_status",
              argumentsJson: '{"order_id":"1042"}',
            },
          ],
          latencyMs: 5,
        },
        {
          kind: "reply",
          text: "Order 1042 is in transit.",
          latencyMs: 5,
        },
        // Turn 4 (c): order intent, no id in text, 1 known id ("1042") -> required; (e) follow-up -> auto
        {
          kind: "tool_call",
          preToolText: "",
          calls: [
            {
              id: "tc-g21-2",
              name: "get_order_status",
              argumentsJson: '{"order_id":"1042"}',
            },
          ],
          latencyMs: 5,
        },
        {
          kind: "reply",
          text: "Still in transit.",
          latencyMs: 5,
        },
        // Turn 5: order intent with 2nd id in text ("order 2099") -> required; follow-up -> auto
        {
          kind: "tool_call",
          preToolText: "",
          calls: [
            {
              id: "tc-g21-3",
              name: "get_order_status",
              argumentsJson: '{"order_id":"2099"}',
            },
          ],
          latencyMs: 5,
        },
        {
          kind: "reply",
          text: "Order 2099 was delivered.",
          latencyMs: 5,
        },
        // Turn 6 (d): order intent, no id in text, 2 known ids -> auto (asks which order)
        {
          kind: "reply",
          text: "Which order would you like me to check, 1042 or 2099?",
          latencyMs: 5,
        },
      ],
    });
    const config = {
      ...DEFAULT_SESSION_CONFIG,
      llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!],
    };
    const runtime = new SessionRuntime({
      sessionId: "sess-g21-tool-choice",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: new FakeVadAdapter({
        labels: [
          { index: 1, startMs: 100, endMs: 300, text: "time" },
          { index: 2, startMs: 1200, endMs: 1400, text: "order no id" },
          { index: 3, startMs: 2400, endMs: 2600, text: "order 1042" },
          { index: 4, startMs: 3600, endMs: 3800, text: "order again" },
          { index: 5, startMs: 4800, endMs: 5000, text: "order 2099" },
          { index: 6, startMs: 6000, endMs: 6200, text: "order ambiguous" },
        ],
      }),
      sttAdapter: new FakeSttAdapter({
        scheduler,
        turns: [
          { text: "What time is it right now?", latencyMs: 5 },
          { text: "Can you check my order again?", latencyMs: 5 },
          { text: "What is the status of order 1042?", latencyMs: 5 },
          { text: "Can you check my order again?", latencyMs: 5 },
          { text: "Also check order 2099.", latencyMs: 5 },
          { text: "Can you check my order again?", latencyMs: 5 },
        ],
      }),
      llmAdapters: [llm],
      ttsAdapter: new FakeTtsAdapter({
        scheduler,
        turns: [
          { durationMs: 40, firstAudioLatencyMs: 5 },
          { durationMs: 40, firstAudioLatencyMs: 5 },
          { durationMs: 40, firstAudioLatencyMs: 5 },
          { durationMs: 40, firstAudioLatencyMs: 5 },
          { durationMs: 40, firstAudioLatencyMs: 5 },
          { durationMs: 40, firstAudioLatencyMs: 5 },
        ],
      }),
      toolExecutor: new FakeToolExecutor({
        scheduler,
        behaviors: {
          get_order_status: {
            latencyMs: 5,
            result: { found: true, status: "ok" },
          },
        },
      }),
      clipSource: new ToneClipSource(config.clips),
      turnStore: new InMemoryTurnStore(),
      turnTimer: new TurnTimer(),
      transport: {
        sendJson: () => {},
        sendBinary: () => {},
        close: () => {},
        getBufferedAmount: () => 0,
      },
      createAudioSink: (cb) =>
        new MockSink(cb, clock, {
          sendJson: () => {},
          sendBinary: () => {},
          close: () => {},
        }),
    });

    runtime.startSession("Asia/Kolkata", 1);
    await flushMicrotasks();

    const frame = new Uint8Array(640);
    const turnEndFrames = [46, 101, 161, 221, 281, 341];
    let seq = 0;
    for (const endSeq of turnEndFrames) {
      while (seq <= endSeq) {
        clock.advance(20);
        runtime.handleMicFrame(frame);
        seq += 1;
      }
      await advanceVirtual(scheduler, 150);
      expect(runtime.state.state).toBe("SPEAKING");
      runtime.handlePlaybackDone(runtime.state.activeTurnId!, 100);
      await flushMicrotasks();
    }

    expect(llm.recordedCalls.map((c) => c.toolChoice)).toEqual([
      "auto",     // Turn 1: non-order
      "auto",     // Turn 2 (a): intent, no id, 0 known ids
      "required", // Turn 3 (b): intent, id in text
      "auto",     // Turn 3 (e): follow-up
      "required", // Turn 4 (c): intent, no id in text, 1 known id
      "auto",     // Turn 4 (e): follow-up
      "required", // Turn 5: intent, id in text (even with 2 known ids)
      "auto",     // Turn 5 (e): follow-up
      "auto",     // Turn 6 (d): intent, no id in text, 2 known ids
    ]);

    runtime.close();
    expect(scheduler.liveCount).toBe(0);
  });

  it("fails over to the next model in llmModels when Groq hits max_tokens with no content or tool call (length_no_output)", async () => {
    const { dispatcher } = createMockGroqDispatcher({
      onModels: (r) => r.json(200, '{"data":[]}'),
      onChat(r, callIndex) {
        if (callIndex === 1) {
          r.sse([
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: { reasoning: "too much thinking", content: "" },
                  finish_reason: "length",
                },
              ],
              x_groq: { usage: { prompt_tokens: 100, completion_tokens: 512 } },
            })}\n\ndata: [DONE]\n\n`,
          ]);
          return;
        }
        r.sse([
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "Recovered on backup model." }, finish_reason: "stop" }],
            x_groq: { usage: { prompt_tokens: 100, completion_tokens: 6 } },
          })}\n\ndata: [DONE]\n\n`,
        ]);
      },
    });

    const h = createHarness({
      config: {
        ...DEFAULT_SESSION_CONFIG,
        llmModels: DEFAULT_SESSION_CONFIG.llmModels.slice(0, 2),
      },
      labels: [{ index: 1, startMs: 100, endMs: 300, text: "hello" }],
      sttTurns: [{ text: "Hello", latencyMs: 5 }],
      ttsTurns: [{ durationMs: 40, firstAudioLatencyMs: 5 }],
      createLlmAdapters: (logger) =>
        makeGroqAdapters(dispatcher, ["qwen/qwen3.8-27b", "openai/gpt-oss-120b"], logger),
    });

    h.runtime.startSession("UTC", 1);
    await vi.waitFor(() => expect(h.runtime.state.state).toBe("LISTENING"), {
      timeout: 2000,
    });
    await flushMicrotasks();

    feedMicFrames(h);
    await advanceVirtual(h.scheduler, 30);
    await vi.waitFor(
      () =>
        expect(
          h.entries.filter((e) => e.msg === "llm_request_summary"),
        ).toHaveLength(2),
      { timeout: 2000 },
    );
    await advanceVirtual(h.scheduler, 100);
    await vi.waitFor(() => expect(h.runtime.state.state).toBe("SPEAKING"), {
      timeout: 2000,
    });

    expect(
      h.sentJson.some(
        (e) => e.type === "agent_text" && e.text === "Recovered on backup model.",
      ),
    ).toBe(true);
    const summaries = h.entries
      .filter((e) => e.msg === "llm_request_summary")
      .map((e) => e.obj as Record<string, unknown>);
    expect(summaries[0]).toMatchObject({
      model: "qwen/qwen3.8-27b",
      purpose: "initial",
      reqGen: 1,
    });
    expect(summaries[1]).toMatchObject({
      model: "openai/gpt-oss-120b",
      purpose: "failover",
      reqGen: 2,
    });

    h.runtime.close();
    expect(h.scheduler.liveCount).toBe(0);
  });

  it("omits the known-id line before any id is seen and appends it after user final or tool result (G20)", async () => {
    const clock = new VirtualClock(1000, Date.UTC(2026, 11, 3, 9, 45, 0));
    const scheduler = new VirtualTimerScheduler(clock);
    const { logger } = createTestLogger();

    const llm = new FakeLlmAdapter({
      scheduler,
      responses: [
        // Turn 1: "Where's my package?" (no id yet) -> tool returns order_id 5521
        {
          kind: "tool_call",
          preToolText: "",
          calls: [
            {
              id: "tc-id-1",
              name: "get_order_status",
              argumentsJson: '{"order_id":"5521"}',
            },
          ],
          latencyMs: 5,
        },
        {
          kind: "reply",
          text: "Your package is out for delivery.",
          latencyMs: 5,
        },
        // Turn 2: "My order number is 1042" (user final introduces 1042)
        {
          kind: "tool_call",
          preToolText: "",
          calls: [
            {
              id: "tc-id-2",
              name: "get_order_status",
              argumentsJson: '{"order_id":"1042"}',
            },
          ],
          latencyMs: 5,
        },
        {
          kind: "reply",
          text: "Order 1042 is in transit.",
          latencyMs: 5,
        },
      ],
    });
    const config = {
      ...DEFAULT_SESSION_CONFIG,
      llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!],
    };
    const runtime = new SessionRuntime({
      sessionId: "sess-g20-known-ids",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: new FakeVadAdapter({
        labels: [
          { index: 1, startMs: 100, endMs: 300, text: "package" },
          { index: 2, startMs: 1200, endMs: 1400, text: "order" },
        ],
      }),
      sttAdapter: new FakeSttAdapter({
        scheduler,
        turns: [
          { text: "Where's my package?", latencyMs: 5 },
          { text: "My order number is 1042", latencyMs: 5 },
        ],
      }),
      llmAdapters: [llm],
      ttsAdapter: new FakeTtsAdapter({
        scheduler,
        turns: [
          { durationMs: 40, firstAudioLatencyMs: 5 },
          { durationMs: 40, firstAudioLatencyMs: 5 },
        ],
      }),
      toolExecutor: new FakeToolExecutor({
        scheduler,
        behaviors: {
          get_order_status: {
            latencyMs: 5,
            result: { found: true, order_id: "5521", status: "out_for_delivery" },
          },
        },
      }),
      clipSource: new ToneClipSource(config.clips),
      turnStore: new InMemoryTurnStore(),
      turnTimer: new TurnTimer(),
      transport: {
        sendJson: () => {},
        sendBinary: () => {},
        close: () => {},
        getBufferedAmount: () => 0,
      },
      createAudioSink: (cb) =>
        new MockSink(cb, clock, {
          sendJson: () => {},
          sendBinary: () => {},
          close: () => {},
        }),
    });

    runtime.startSession("Asia/Kolkata", 1);
    await flushMicrotasks();

    const frame = new Uint8Array(640);
    // Turn 1
    for (let seq = 0; seq <= 46; seq += 1) {
      clock.advance(20);
      runtime.handleMicFrame(frame);
    }
    await advanceVirtual(scheduler, 150);
    expect(runtime.state.state).toBe("SPEAKING");
    runtime.handlePlaybackDone(runtime.state.activeTurnId!, 100);
    await flushMicrotasks();

    // Turn 2
    for (let seq = 47; seq <= 101; seq += 1) {
      clock.advance(20);
      runtime.handleMicFrame(frame);
    }
    await advanceVirtual(scheduler, 150);
    expect(runtime.state.state).toBe("SPEAKING");

    expect(llm.recordedCalls).toHaveLength(4);
    const turn1Req1Sys = llm.recordedCalls[0]!.messages[0]!.content ?? "";
    const turn1FollowUpSys = llm.recordedCalls[1]!.messages[0]!.content ?? "";
    const turn2Req1Sys = llm.recordedCalls[2]!.messages[0]!.content ?? "";

    // Before any ID is seen: line is absent
    expect(turn1Req1Sys).not.toContain("Order numbers mentioned in this call:");
    // After tool result returns order_id 5521: line appears on follow-up
    expect(turn1FollowUpSys).toContain(
      "Order numbers mentioned in this call: 5521.",
    );
    // After Turn 2 user final mentions order 1042: both 5521 and 1042 appear
    expect(turn2Req1Sys).toContain(
      "Order numbers mentioned in this call: 5521, 1042.",
    );

    runtime.close();
    expect(scheduler.liveCount).toBe(0);
  });

  it("clears echoRefAt when an event clears echoSuspect after set_echo_reference runs", async () => {
    const clock = new VirtualClock(1000);
    const scheduler = new VirtualTimerScheduler(clock);
    const { logger } = createTestLogger();
    const config = {
      ...DEFAULT_SESSION_CONFIG,
      maxCallMs: 5000,
    };

    const runtime = new SessionRuntime({
      sessionId: "sess-echo-ref-clear",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: new FakeVadAdapter({
        labels: [
          { index: 1, startMs: 100, endMs: 300, text: "turn 1" },
          // Starts during SPEAKING (~1040 ms) and stays open past PLAYBACK_DONE
          { index: 2, startMs: 1040, endMs: 5000, text: "echo" },
        ],
      }),
      sttAdapter: new FakeSttAdapter({
        scheduler,
        turns: [{ text: "Hello", latencyMs: 5 }],
      }),
      llmAdapters: [
        new FakeLlmAdapter({
          scheduler,
          responses: [{ kind: "reply", text: "Hi there.", latencyMs: 5 }],
        }),
      ],
      ttsAdapter: new FakeTtsAdapter({
        scheduler,
        turns: [{ durationMs: 40, firstAudioLatencyMs: 5 }],
      }),
      toolExecutor: new FakeToolExecutor({ scheduler }),
      clipSource: new ToneClipSource(config.clips),
      turnStore: new InMemoryTurnStore(),
      turnTimer: new TurnTimer(),
      transport: {
        sendJson: () => {},
        sendBinary: () => {},
        close: () => {},
        getBufferedAmount: () => 0,
      },
      createAudioSink: (cb) =>
        new MockSink(cb, clock, {
          sendJson: () => {},
          sendBinary: () => {},
          close: () => {},
        }),
    });

    runtime.startSession("UTC", 1);
    await flushMicrotasks();

    const frame = new Uint8Array(640);
    // Turn 1 reaches SPEAKING at seq 46 (~920 ms); label 2 starts at 1040 ms and confirms after ~256 ms (~seq 65)
    for (let seq = 0; seq <= 70; seq += 1) {
      clock.advance(20);
      runtime.handleMicFrame(frame);
      if (seq === 46) {
        await advanceVirtual(scheduler, 150);
        expect(runtime.state.state).toBe("SPEAKING");
      }
    }
    await flushMicrotasks();
    expect(runtime.state.captureTurnId).toBe(2);

    // PLAYBACK_DONE sets echoSuspect = true and executes set_echo_reference
    runtime.handlePlaybackDone(1, 40);
    await flushMicrotasks();
    expect(runtime.state.echoSuspect).toBe(true);
    expect(runtime.getEchoRefAt()).not.toBeNull();

    // TIMEOUT(max_call) enters goodbye clip, clearing echoSuspect without VAD_END/VOICED_AFTER_REF
    await advanceVirtual(scheduler, 5000);
    expect(runtime.state.echoSuspect).toBe(false);
    expect(runtime.getEchoRefAt()).toBeNull();

    runtime.close();
    expect(scheduler.liveCount).toBe(0);
  });

  it("aborts the first LLM request on TIMEOUT(llm_first_token) failover and logs no initial llm_request_summary", async () => {
    const signals: AbortSignal[] = [];
    const seenModels: string[] = [];

    const firstSlowAdapter: LlmAdapter = {
      name: "groq",
      model: "qwen/qwen3.8-27b",
      stream(_messages, _tools, signal) {
        signals.push(signal);
        seenModels.push("qwen/qwen3.8-27b");
        return {
          async *[Symbol.asyncIterator]() {
            await new Promise<void>((resolve) => {
              if (signal.aborted) {
                resolve();
                return;
              }
              signal.addEventListener("abort", () => resolve(), { once: true });
            });
            yield { type: "done", finishReason: "abort" };
          },
        };
      },
    };

    const backupAdapter: LlmAdapter = {
      name: "groq",
      model: "openai/gpt-oss-120b",
      stream(_messages, _tools, signal) {
        signals.push(signal);
        seenModels.push("openai/gpt-oss-120b");
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "token", text: "Backup reply." };
            yield { type: "done", finishReason: "stop" };
          },
        };
      },
    };

    const h = createHarness({
      config: {
        ...DEFAULT_SESSION_CONFIG,
        llmModels: DEFAULT_SESSION_CONFIG.llmModels.slice(0, 2),
      },
      labels: [{ index: 1, startMs: 100, endMs: 300, text: "hello" }],
      sttTurns: [{ text: "Hello", latencyMs: 5 }],
      ttsTurns: [{ durationMs: 40, firstAudioLatencyMs: 5 }],
      llmAdapters: [firstSlowAdapter, backupAdapter],
    });

    h.runtime.startSession("UTC", 1);
    await flushMicrotasks();
    feedMicFrames(h);
    await advanceVirtual(h.scheduler, 20);

    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);

    // Trigger TIMEOUT(llm_first_token) at 2000 ms -> failover to model 1
    await advanceVirtual(h.scheduler, h.runtime.state.state === "THINKING" ? DEFAULT_SESSION_CONFIG.llmFirstTokenMs : 0);

    expect(signals).toHaveLength(2);
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);
    expect(seenModels).toEqual(["qwen/qwen3.8-27b", "openai/gpt-oss-120b"]);
    expect(
      h.sentJson.some(
        (e) => e.type === "agent_text" && e.text === "Backup reply.",
      ),
    ).toBe(true);
    h.runtime.close();
    expect(h.scheduler.liveCount).toBe(0);
  });

  it("omits initial llm_request_summary when GroqLlmAdapter is aborted at TIMEOUT(llm_first_token) failover", async () => {
    let releaseFirstHeaders: (() => void) | null = null;
    const { dispatcher } = createMockGroqDispatcher({
      onModels: (r) => r.json(200, '{"data":[]}'),
      onChat(r, callIndex) {
        if (callIndex === 1) {
          releaseFirstHeaders = () =>
            r.sse([
              `data: ${JSON.stringify({
                choices: [{ delta: { content: "Late." }, finish_reason: "stop" }],
              })}\n\ndata: [DONE]\n\n`,
            ]);
          return;
        }
        r.sse([
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "Failover ok." }, finish_reason: "stop" }],
            x_groq: { usage: { prompt_tokens: 12, completion_tokens: 3, completion_time: 0.02 } },
          })}\n\ndata: [DONE]\n\n`,
        ]);
      },
    });

    const h = createHarness({
      config: {
        ...DEFAULT_SESSION_CONFIG,
        llmModels: DEFAULT_SESSION_CONFIG.llmModels.slice(0, 2),
      },
      labels: [{ index: 1, startMs: 100, endMs: 300, text: "hello" }],
      sttTurns: [{ text: "Hello", latencyMs: 5 }],
      ttsTurns: [{ durationMs: 40, firstAudioLatencyMs: 5 }],
      createLlmAdapters: (logger) =>
        makeGroqAdapters(dispatcher, ["qwen/qwen3.8-27b", "openai/gpt-oss-120b"], logger),
    });

    h.runtime.startSession("UTC", 1);
    await vi.waitFor(() => expect(h.runtime.state.state).toBe("LISTENING"), {
      timeout: 2000,
    });
    await flushMicrotasks();

    feedMicFrames(h);
    await advanceVirtual(h.scheduler, 20);
    await vi.waitFor(() => expect(releaseFirstHeaders).not.toBeNull(), {
      timeout: 2000,
    });

    // Advance past llmFirstTokenMs -> TIMEOUT(llm_first_token) -> failover
    await advanceVirtual(h.scheduler, DEFAULT_SESSION_CONFIG.llmFirstTokenMs);
    await vi.waitFor(
      () =>
        expect(
          h.entries.some((e) => e.msg === "llm_request_summary"),
        ).toBe(true),
      { timeout: 2000 },
    );

    // Even if the delayed first response arrives later, it was aborted and logs no summary
    releaseFirstHeaders!();
    await flushMicrotasks();

    const summaries = h.entries
      .filter((e) => e.msg === "llm_request_summary")
      .map((e) => e.obj as Record<string, unknown>);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      turnId: 1,
      reqGen: 2,
      purpose: "failover",
      model: "openai/gpt-oss-120b",
    });

    h.runtime.close();
    expect(h.scheduler.liveCount).toBe(0);
  });

  it("handles client interrupt during SPEAKING: aborts TTS, clears sink, records detect_to_stop_ms, and starts next turn", async () => {
    const h = createHarness({
      singleModel: true,
      labels: [
        { index: 1, startMs: 100, endMs: 400, text: "turn one" },
        { index: 2, startMs: 1350, endMs: 1650, text: "turn two" },
      ],
      sttTurns: [
        { text: "Tell me a story", latencyMs: 10 },
        { text: "Stop and answer", latencyMs: 10 },
      ],
      llmResponses: [
        {
          kind: "reply",
          text: "First sentence of long reply. Second sentence of long reply.",
          latencyMs: 10,
        },
        { kind: "reply", text: "New concise answer.", latencyMs: 10 },
      ],
      ttsTurns: [
        { durationMs: 4000, firstAudioLatencyMs: 20, chunkBytes: 960 },
        { durationMs: 120, firstAudioLatencyMs: 20, chunkBytes: 960 },
      ],
    });
    const abortTurnSpy = vi.spyOn(h.getSink(), "abortTurn");

    h.runtime.startSession("UTC", 1);
    await flushMicrotasks();

    // Advance through Turn 1 speech until SPEAKING starts emitting audio frames.
    feedMicFrames(h, 55);
    await advanceVirtual(h.scheduler, 350);
    expect(h.runtime.state.state).toBe("SPEAKING");
    expect(h.sentBinary.length).toBeGreaterThan(0);

    // Client sends interrupt mid-playback.
    h.runtime.handleInterrupt(1, 240, 11.5);
    await flushMicrotasks();

    expect(abortTurnSpy).toHaveBeenCalledWith(1);
    expect(h.runtime.state.state).toBe("LISTENING");
    const turn1Metrics = h.sentJson.find(
      (e): e is Extract<ServerJsonEvent, { type: "turn_metrics" }> =>
        e.type === "turn_metrics" && e.turn_id === 1,
    );
    expect(turn1Metrics).toBeDefined();
    expect(turn1Metrics?.outcome).toBe("interrupted");
    expect(turn1Metrics?.interrupted).toBe(true);
    expect(turn1Metrics?.t0_seq).not.toBeNull();
    expect(turn1Metrics?.detect_to_stop_ms).toBe(11.5);

    // Advance through Turn 2 speech; must complete cleanly as turn 2.
    feedMicFrames(h, 65);
    await advanceVirtual(h.scheduler, 400);
    expect(
      h.sentJson.some(
        (e) =>
          e.type === "agent_text" &&
          e.turn_id === 2 &&
          e.text === "New concise answer.",
      ),
    ).toBe(true);

    h.runtime.close();
  });

  it("ignores THINKING interrupt before ack and accepts THINKING interrupt after ack with detect_to_stop_ms", async () => {
    const h = createHarness({
      singleModel: true,
      llmResponses: [
        {
          kind: "reply",
          text: "Completed after stale interrupt.",
          latencyMs: 100,
        },
        {
          kind: "tool_call",
          calls: [
            { id: "c1", name: "get_current_time", argumentsJson: "{}" },
          ],
          latencyMs: 20,
        },
      ],
      labels: [
        { index: 1, startMs: 100, endMs: 400, text: "first" },
        { index: 2, startMs: 1420, endMs: 1720, text: "second" },
      ],
      sttTurns: [
        { text: "Hello", latencyMs: 10 },
        { text: "What time is it", latencyMs: 10 },
      ],
      ttsTurns: [{ durationMs: 80, firstAudioLatencyMs: 10 }],
      toolDefaultLatencyMs: 500,
    });

    h.runtime.startSession("UTC", 1);
    await flushMicrotasks();

    // Turn 1 enters THINKING without ack -> client interrupt must be ignored & not leak detect_to_stop_ms.
    feedMicFrames(h, 55);
    await advanceVirtual(h.scheduler, 20);
    expect(h.runtime.state.state).toBe("THINKING");
    expect(h.runtime.state.ackSentForTurn).toBe(false);
    h.runtime.handleInterrupt(1, 0, 99.9);
    await advanceVirtual(h.scheduler, 200);
    h.runtime.handlePlaybackDone(1, 80);
    await flushMicrotasks();

    const m1 = h.sentJson.find(
      (e): e is Extract<ServerJsonEvent, { type: "turn_metrics" }> =>
        e.type === "turn_metrics" && e.turn_id === 1,
    );
    expect(m1?.outcome).toBe("ok");
    expect(m1?.interrupted).toBe(false);
    expect(m1?.detect_to_stop_ms).toBeNull();

    // Turn 2 triggers tool call -> ack clip plays in THINKING (ackSentForTurn = true) -> interrupt accepted.
    feedMicFrames(h, 65);
    await advanceVirtual(h.scheduler, 60);
    expect(h.runtime.state.state).toBe("THINKING");
    expect(h.runtime.state.ackSentForTurn).toBe(true);
    h.runtime.handleInterrupt(2, 40, 8.25);
    await flushMicrotasks();

    const m2 = h.sentJson.find(
      (e): e is Extract<ServerJsonEvent, { type: "turn_metrics" }> =>
        e.type === "turn_metrics" && e.turn_id === 2,
    );
    expect(m2?.outcome).toBe("interrupted");
    expect(m2?.interrupted).toBe(true);
    expect(m2?.detect_to_stop_ms).toBe(8.25);

    h.runtime.close();
  });

  it("sets turn_metrics.llm_provider to the model that made the tool call after failover, ignoring follow-up model (D2)", async () => {
    const { dispatcher } = createMockGroqDispatcher({
      onModels: (r) => r.json(200, '{"data":[]}'),
      onChat(r, callIndex) {
        if (callIndex === 1) {
          // qwen/qwen3.8-27b fails pre-first-token
          r.sse([`event: error\ndata: ${JSON.stringify({ error: { message: "transient" } })}\n\n`]);
          return;
        }
        if (callIndex === 2) {
          // openai/gpt-oss-120b makes the tool call
          r.sse([
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_d2",
                        function: {
                          name: "get_order_status",
                          arguments: '{"order_id":"1042"}',
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            })}\n\ndata: [DONE]\n\n`,
          ]);
          return;
        }
        // qwen/qwen3.8-27b handles the follow-up
        r.sse([
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "Your order shipped." }, finish_reason: "stop" }],
          })}\n\ndata: [DONE]\n\n`,
        ]);
      },
    });

    const h = createHarness({
      config: { ...DEFAULT_SESSION_CONFIG, llmModels: DEFAULT_SESSION_CONFIG.llmModels.slice(0, 2) },
      labels: [{ index: 1, startMs: 100, endMs: 300, text: "order" }],
      sttTurns: [{ text: "Check order 1042", latencyMs: 5 }],
      ttsTurns: [{ durationMs: 40, firstAudioLatencyMs: 5 }],
      toolDefaultLatencyMs: 5,
      createLlmAdapters: (logger) =>
        makeGroqAdapters(dispatcher, ["qwen/qwen3.8-27b", "openai/gpt-oss-120b"], logger),
    });

    h.runtime.startSession("UTC", 1);
    await vi.waitFor(() => expect(h.runtime.state.state).toBe("LISTENING"), { timeout: 2000 });
    await flushMicrotasks();

    feedMicFrames(h);
    await advanceVirtual(h.scheduler, 30);
    await vi.waitFor(
      () => expect(h.entries.filter((e) => e.msg === "llm_request_summary")).toHaveLength(2),
      { timeout: 2000 },
    );
    await advanceVirtual(h.scheduler, 30);
    await vi.waitFor(
      () => expect(h.entries.filter((e) => e.msg === "llm_request_summary")).toHaveLength(3),
      { timeout: 2000 },
    );
    await advanceVirtual(h.scheduler, 100);
    await vi.waitFor(
      () => expect(h.sentJson.some((e) => e.type === "agent_audio_end" && e.turn_id === 1)).toBe(true),
      { timeout: 2000 },
    );

    const audioEnd = h.sentJson.find(
      (e): e is Extract<ServerJsonEvent, { type: "agent_audio_end" }> =>
        e.type === "agent_audio_end" && e.turn_id === 1,
    )!;
    h.runtime.handlePlaybackDone(1, audioEnd.total_bytes / 48);
    await flushMicrotasks();

    const metrics = h.sentJson.find(
      (e): e is Extract<ServerJsonEvent, { type: "turn_metrics" }> =>
        e.type === "turn_metrics" && e.turn_id === 1,
    );
    expect(metrics?.llm_provider).toBe("groq:openai/gpt-oss-120b");
    expect(h.turnStore.metrics[0]?.llm_provider).toBe("groq:openai/gpt-oss-120b");

    h.runtime.close();
  });

  it("B1: persists stt_timeout, sends fallback clip, returns to LISTENING, and completes next turn", async () => {
    const h = createHarness({
      labels: [
        { index: 1, startMs: 100, endMs: 500, text: "one" },
        { index: 2, startMs: 1400, endMs: 1800, text: "two" },
      ],
      sttTurns: [
        { text: "", latencyMs: 5000 },
        { text: "hello again", latencyMs: 20 },
      ],
      llmResponses: [{ kind: "reply", text: "Normal reply.", latencyMs: 20 }],
    });
    h.runtime.startSession("UTC", 1);
    await flushMicrotasks();

    const frame = new Uint8Array(640);
    for (let i = 0; i <= 54; i += 1) {
      h.clock.advance(20);
      h.runtime.handleMicFrame(frame);
    }
    await advanceVirtual(h.scheduler, 1050);

    expect(h.turnStore.errors).toHaveLength(1);
    expect(h.turnStore.errors[0]).toMatchObject({
      turnId: 1,
      stage: "stt",
      code: "stt_timeout",
      message: "stt_final",
      recoverable: true,
    });
    expect(h.runtime.state.state).toBe("SPEAKING");
    expect(h.runtime.state.activeTurnKind).toBe("clip");
    const clipTurnId = h.runtime.state.activeTurnId!;
    expect(
      h.sentJson.some(
        (e) => e.type === "audio_start" && e.turn_id === clipTurnId && e.kind === "clip",
      ),
    ).toBe(true);
    expect(
      h.sentJson.some(
        (e) =>
          e.type === "agent_audio_end" &&
          e.turn_id === clipTurnId &&
          e.total_bytes === DEFAULT_SESSION_CONFIG.clips.fallback.bytes,
      ),
    ).toBe(true);
    expect(
      h.turnStore.turns.some(
        (t) => t.turnId === clipTurnId && t.role === "agent" && t.kind === "clip",
      ),
    ).toBe(true);

    h.runtime.handlePlaybackDone(
      clipTurnId,
      DEFAULT_SESSION_CONFIG.clips.fallback.bytes / 48,
    );
    await flushMicrotasks();
    expect(h.runtime.state.state).toBe("LISTENING");

    for (let i = 55; i <= 125; i += 1) {
      h.clock.advance(20);
      h.runtime.handleMicFrame(frame);
    }
    await advanceVirtual(h.scheduler, 200);
    expect(h.runtime.state.state).toBe("SPEAKING");
    const replyTurnId = h.runtime.state.activeTurnId!;
    h.runtime.handlePlaybackDone(replyTurnId, 100);
    await flushMicrotasks();

    expect(h.runtime.state.state).toBe("LISTENING");
    expect(h.turnStore.errors).toHaveLength(1);
    expect(
      h.turnStore.turns.some(
        (t) => t.turnId === replyTurnId && t.role === "agent" && t.kind === "reply" && t.text === "Normal reply.",
      ),
    ).toBe(true);
    expect(
      h.turnStore.metrics.some((m) => m.turn_id === replyTurnId && m.outcome === "ok"),
    ).toBe(true);

    h.runtime.close();
    expect(h.scheduler.liveCount).toBe(0);
  });

  it("B2: exhausts multi-model LLM chain, logs one row per failure, sends fallback clip, and completes next turn", async () => {
    const clock = new VirtualClock();
    const scheduler = new VirtualTimerScheduler(clock);
    const { logger } = createTestLogger();
    const sentJson: ServerJsonEvent[] = [];
    const transport: SessionTransport = {
      sendJson: (ev) => sentJson.push(ev),
      sendBinary: () => {},
      close: () => {},
      getBufferedAmount: () => 0,
    };

    const config: SessionConfig = {
      ...DEFAULT_SESSION_CONFIG,
      llmModels: DEFAULT_SESSION_CONFIG.llmModels.slice(0, 2),
    };
    const llm0 = new FakeLlmAdapter({
      scheduler,
      model: config.llmModels[0]!.model,
      responses: [
        {
          kind: "error",
          error: new AdapterError({
            stage: "llm",
            code: "llm_rate_limit",
            message: "rate limited",
            retryable: true,
          }),
          latencyMs: 10,
        },
        { kind: "reply", text: "Recovered on next turn.", latencyMs: 15 },
      ],
    });
    const llm1 = new FakeLlmAdapter({
      scheduler,
      model: config.llmModels[1]!.model,
      responses: [
        {
          kind: "error",
          error: new AdapterError({
            stage: "llm",
            code: "llm_error",
            message: "chain exhausted",
            retryable: true,
          }),
          latencyMs: 10,
        },
      ],
    });
    const turnStore = new InMemoryTurnStore();
    const runtime = new SessionRuntime({
      sessionId: "sess-b2",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: new FakeVadAdapter({
        labels: [
          { index: 1, startMs: 100, endMs: 500, text: "one" },
          { index: 2, startMs: 1400, endMs: 1800, text: "two" },
        ],
      }),
      sttAdapter: new FakeSttAdapter({
        scheduler,
        turns: [
          { text: "one", latencyMs: 20 },
          { text: "two", latencyMs: 20 },
        ],
      }),
      llmAdapters: [llm0, llm1],
      ttsAdapter: new FakeTtsAdapter({
        scheduler,
        turns: [{ durationMs: 80, firstAudioLatencyMs: 10 }],
      }),
      toolExecutor: new FakeToolExecutor({ scheduler }),
      clipSource: new ToneClipSource(config.clips),
      turnStore,
      turnTimer: new TurnTimer(),
      transport,
      createAudioSink: (cb) => new MockSink(cb, clock, transport),
    });

    runtime.startSession("UTC", 1);
    await flushMicrotasks();

    const frame = new Uint8Array(640);
    for (let i = 0; i <= 54; i += 1) {
      clock.advance(20);
      runtime.handleMicFrame(frame);
    }
    await advanceVirtual(scheduler, 100);

    expect(llm0.recordedCalls).toHaveLength(1);
    expect(llm1.recordedCalls).toHaveLength(1);
    expect(turnStore.errors).toHaveLength(2);
    expect(turnStore.errors[0]).toMatchObject({
      turnId: 1,
      stage: "llm",
      code: "llm_rate_limit",
      message: `[failover model=${config.llmModels[0]!.model}] rate limited`,
      recoverable: true,
    });
    expect(turnStore.errors[1]).toMatchObject({
      turnId: 1,
      stage: "llm",
      code: "llm_error",
      message: "chain exhausted",
      recoverable: true,
    });
    expect(runtime.state.state).toBe("SPEAKING");
    expect(runtime.state.activeTurnKind).toBe("clip");
    const clipTurnId = runtime.state.activeTurnId!;
    expect(
      sentJson.some(
        (e) => e.type === "audio_start" && e.turn_id === clipTurnId && e.kind === "clip",
      ),
    ).toBe(true);
    expect(
      sentJson.some(
        (e) =>
          e.type === "agent_audio_end" &&
          e.turn_id === clipTurnId &&
          e.total_bytes === config.clips.fallback.bytes,
      ),
    ).toBe(true);

    runtime.handlePlaybackDone(clipTurnId, config.clips.fallback.bytes / 48);
    await flushMicrotasks();
    expect(runtime.state.state).toBe("LISTENING");

    for (let i = 55; i <= 125; i += 1) {
      clock.advance(20);
      runtime.handleMicFrame(frame);
    }
    await advanceVirtual(scheduler, 200);
    expect(runtime.state.state).toBe("SPEAKING");
    const replyTurnId = runtime.state.activeTurnId!;
    runtime.handlePlaybackDone(replyTurnId, 80);
    await flushMicrotasks();

    expect(runtime.state.state).toBe("LISTENING");
    expect(turnStore.errors).toHaveLength(2);
    expect(
      turnStore.turns.some(
        (t) =>
          t.turnId === replyTurnId &&
          t.role === "agent" &&
          t.kind === "reply" &&
          t.text === "Recovered on next turn.",
      ),
    ).toBe(true);
    expect(
      turnStore.metrics.some((m) => m.turn_id === replyTurnId && m.outcome === "ok"),
    ).toBe(true);

    runtime.close();
    expect(scheduler.liveCount).toBe(0);
  });

  it("B3: persists exactly one tts_timeout row even if abort rejects adapter stream, sends fallback clip, and completes next turn", async () => {
    const clock = new VirtualClock();
    const scheduler = new VirtualTimerScheduler(clock);
    const { logger } = createTestLogger();
    const sentJson: ServerJsonEvent[] = [];
    const transport: SessionTransport = {
      sendJson: (ev) => sentJson.push(ev),
      sendBinary: () => {},
      close: () => {},
      getBufferedAmount: () => 0,
    };

    const config = DEFAULT_SESSION_CONFIG;
    const baseTts = new FakeTtsAdapter({
      scheduler,
      turns: [{ durationMs: 80, firstAudioLatencyMs: 10 }],
    });
    let ttsTurnCount = 0;
    const ttsAdapter: import("../adapters/types.js").TtsAdapter = {
      name: "abort-on-timeout-tts",
      capabilities: baseTts.capabilities,
      open: async (cfg) => {
        const inner = await baseTts.open(cfg);
        return {
          startTurn: (turnId, signal) => {
            ttsTurnCount += 1;
            if (ttsTurnCount === 1) {
              return {
                push() {},
                end() {},
                audio: {
                  [Symbol.asyncIterator]() {
                    return {
                      next: () =>
                        new Promise<IteratorResult<import("../adapters/types.js").TtsAudioChunk>>(
                          (_resolve, reject) => {
                            const abortErr = new AdapterError({
                              stage: "tts",
                              code: "tts_error",
                              message: "aborted by timeout",
                              retryable: true,
                            });
                            if (signal.aborted) {
                              reject(abortErr);
                              return;
                            }
                            signal.addEventListener("abort", () => reject(abortErr), {
                              once: true,
                            });
                          },
                        ),
                    };
                  },
                },
              };
            }
            return inner.startTurn(turnId, signal);
          },
          ping: () => inner.ping(),
          close: () => inner.close(),
        };
      },
    };

    const turnStore = new InMemoryTurnStore();
    const runtime = new SessionRuntime({
      sessionId: "sess-b3",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: new FakeVadAdapter({
        labels: [
          { index: 1, startMs: 100, endMs: 500, text: "one" },
          { index: 2, startMs: 1400, endMs: 1800, text: "two" },
        ],
      }),
      sttAdapter: new FakeSttAdapter({
        scheduler,
        turns: [
          { text: "one", latencyMs: 20 },
          { text: "two", latencyMs: 20 },
        ],
      }),
      llmAdapters: [
        new FakeLlmAdapter({
          scheduler,
          responses: [
            { kind: "reply", text: "First reply.", latencyMs: 10 },
            { kind: "reply", text: "Turn 2 ok.", latencyMs: 10 },
          ],
        }),
      ],
      ttsAdapter,
      toolExecutor: new FakeToolExecutor({ scheduler }),
      clipSource: new ToneClipSource(config.clips),
      turnStore,
      turnTimer: new TurnTimer(),
      transport,
      createAudioSink: (cb) => new MockSink(cb, clock, transport),
    });

    runtime.startSession("UTC", 1);
    await flushMicrotasks();

    const frame = new Uint8Array(640);
    for (let i = 0; i <= 54; i += 1) {
      clock.advance(20);
      runtime.handleMicFrame(frame);
    }
    await advanceVirtual(scheduler, 1600);

    expect(turnStore.errors).toHaveLength(1);
    expect(turnStore.errors[0]).toMatchObject({
      turnId: 1,
      stage: "tts",
      code: "tts_timeout",
      message: "tts_first_audio",
      recoverable: true,
    });
    expect(runtime.state.state).toBe("SPEAKING");
    expect(runtime.state.activeTurnKind).toBe("clip");
    const clipTurnId = runtime.state.activeTurnId!;
    expect(
      sentJson.some(
        (e) => e.type === "audio_start" && e.turn_id === clipTurnId && e.kind === "clip",
      ),
    ).toBe(true);
    expect(
      sentJson.some(
        (e) =>
          e.type === "agent_audio_end" &&
          e.turn_id === clipTurnId &&
          e.total_bytes === config.clips.fallback.bytes,
      ),
    ).toBe(true);
    expect(
      turnStore.turns.some(
        (t) => t.turnId === clipTurnId && t.role === "agent" && t.kind === "clip",
      ),
    ).toBe(true);

    runtime.handlePlaybackDone(clipTurnId, config.clips.fallback.bytes / 48);
    await flushMicrotasks();
    expect(runtime.state.state).toBe("LISTENING");

    for (let i = 55; i <= 125; i += 1) {
      clock.advance(20);
      runtime.handleMicFrame(frame);
    }
    await advanceVirtual(scheduler, 200);
    expect(runtime.state.state).toBe("SPEAKING");
    const replyTurnId = runtime.state.activeTurnId!;
    runtime.handlePlaybackDone(replyTurnId, 80);
    await flushMicrotasks();

    expect(runtime.state.state).toBe("LISTENING");
    expect(turnStore.errors).toHaveLength(1);
    expect(
      turnStore.turns.some(
        (t) =>
          t.turnId === replyTurnId &&
          t.role === "agent" &&
          t.kind === "reply" &&
          t.text === "Turn 2 ok.",
      ),
    ).toBe(true);
    expect(
      turnStore.metrics.some((m) => m.turn_id === replyTurnId && m.outcome === "ok"),
    ).toBe(true);

    runtime.close();
    expect(scheduler.liveCount).toBe(0);
  });
});
