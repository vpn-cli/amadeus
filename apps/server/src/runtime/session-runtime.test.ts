import type { AudioStartKind, ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { ToneClipSource } from "../adapters/fakes/clip-source.js";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import { AdapterError } from "../adapters/types.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import { DEFAULT_SESSION_CONFIG } from "../session/config.js";
import { VirtualClock } from "./clock.js";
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
  readonly ttsTurns?: readonly import("../adapters/fakes/fake-tts.js").ScriptedTtsTurn[];
  readonly labels?: readonly import("../adapters/fakes/fake-vad.js").VadLabel[];
  readonly singleModel?: boolean;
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
  const toolExecutor = new FakeToolExecutor({ scheduler });
  const turnStore = new InMemoryTurnStore();
  const turnTimer = new TurnTimer();

  const config = options.singleModel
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
    llmAdapters: [llmAdapter],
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
            code: "llm_sync_boom",
            message: "sync fail",
            retryable: true,
          }),
          throwSync: true,
        },
        {
          kind: "error",
          error: new AdapterError({
            stage: "llm",
            code: "llm_async_boom",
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
      h.sentJson.some((e) => e.type === "error" && e.code === "llm_sync_boom"),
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
      h.sentJson.some((e) => e.type === "error" && e.code === "llm_async_boom"),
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
});
