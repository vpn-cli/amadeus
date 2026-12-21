import {
  ServerJsonEventSchema,
  decodeAgentAudioFrame,
  type ServerJsonEvent,
} from "@amadeus/protocol";
import { SpanStatusCode, type HrTime } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
} from "@opentelemetry/sdk-trace";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, type RawData } from "ws";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import { buildApp } from "../app.js";
import { createOtelTracing } from "../metrics/otel-tracing.js";
import { rawDataToUint8Array, rawDataToUtf8 } from "../ws/raw-data.js";
import type { AgentHandlerOptions } from "./handler.js";

/** Counts the TracingTurnStore objects that the handler makes. */
const made = vi.hoisted(() => ({ tracingStores: 0 }));
vi.mock("../metrics/tracing-turn-store.js", async (importOriginal) => {
  const mod =
    await importOriginal<typeof import("../metrics/tracing-turn-store.js")>();
  class CountingTracingTurnStore extends mod.TracingTurnStore {
    constructor(options: ConstructorParameters<typeof mod.TracingTurnStore>[0]) {
      super(options);
      made.tracingStores += 1;
    }
  }
  return { ...mod, TracingTurnStore: CountingTracingTurnStore };
});

// Each test builds an app and runs a real-time WebSocket call. The first test also pays the
// cold start of buildApp, which under CPU load can take longer than the 5000 ms vitest default.
const CALL_TEST_TIMEOUT_MS = 15_000;

const STAGE_FIELDS = {
  vad_end: "vad_end_ms",
  stt_final: "stt_final_ms",
  llm_first_token: "llm_first_token_ms",
  tool: "tool_ms",
  first_sentence: "first_sentence_ms",
  ack_audio: "ack_audio_ms",
  tts_first_audio: "tts_first_audio_ms",
  total: "total_ms",
} as const;

function hrToMs(t: HrTime): number {
  return t[0] * 1000 + t[1] / 1e6;
}

function attachWsRecorder(ws: WebSocket) {
  const jsonEvents: ServerJsonEvent[] = [];
  const binaryFrames: Uint8Array[] = [];
  const jsonWaiters: Array<{ count: number; resolve: () => void }> = [];

  ws.on("message", (data: RawData, isBinary: boolean) => {
    if (isBinary) {
      binaryFrames.push(rawDataToUint8Array(data));
      return;
    }
    jsonEvents.push(ServerJsonEventSchema.parse(JSON.parse(rawDataToUtf8(data))));
    for (let i = jsonWaiters.length - 1; i >= 0; i -= 1) {
      if (jsonEvents.length >= jsonWaiters[i]!.count) {
        jsonWaiters[i]!.resolve();
        jsonWaiters.splice(i, 1);
      }
    }
  });

  const closePromise = new Promise<{ code: number }>((resolve) => {
    ws.once("close", (code) => resolve({ code }));
  });

  return {
    jsonEvents,
    binaryFrames,
    closePromise,
    waitForJsonCount(count: number): Promise<void> {
      if (jsonEvents.length >= count) {
        return Promise.resolve();
      }
      return new Promise((resolve) => jsonWaiters.push({ count, resolve }));
    },
  };
}

const createAdapters: NonNullable<AgentHandlerOptions["createAdapters"]> = ({
  scheduler,
}) => ({
  vadAdapter: new FakeVadAdapter({
    labels: [{ index: 1, startMs: 100, endMs: 300, text: "hi" }],
  }),
  sttAdapter: new FakeSttAdapter({
    scheduler,
    turns: [{ text: "Hello agent", latencyMs: 10 }],
  }),
  llmAdapters: [
    new FakeLlmAdapter({
      scheduler,
      responses: [{ kind: "reply", text: "Hi human.", latencyMs: 10 }],
    }),
  ],
  ttsAdapter: new FakeTtsAdapter({
    scheduler,
    turns: [{ durationMs: 60, firstAudioLatencyMs: 10 }],
  }),
  toolExecutor: new FakeToolExecutor({ scheduler }),
});

describe("agent handler call traces (P2 traces)", () => {
  const apps: FastifyInstance[] = [];
  const sockets: WebSocket[] = [];

  beforeEach(() => {
    made.tracingStores = 0;
  });

  afterEach(async () => {
    for (const ws of sockets.splice(0)) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
      }
    }
    for (const app of apps.splice(0)) {
      await app.close();
    }
  });

  async function openSession(agentOptions: AgentHandlerOptions) {
    const app = await buildApp({ logger: false, voiceMode: "agent", agentOptions });
    apps.push(app);
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    // app.inject, not fetch: fetch refuses the "bad ports" of the Fetch standard (for
    // example 6000), and port 0 can give one of them when the OS port range starts at 1024.
    const createRes = await app.inject({ method: "POST", url: "/sessions" });
    const { session_id } = createRes.json<{ session_id: string }>();
    const ws = new WebSocket(
      `${baseUrl.replace(/^http/i, "ws")}/ws/voice?session_id=${encodeURIComponent(session_id)}`,
    );
    sockets.push(ws);
    const rec = attachWsRecorder(ws);
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));
    ws.send(
      JSON.stringify({ type: "session_start", timezone: "UTC", protocol_version: 1 }),
    );
    await rec.waitForJsonCount(2);
    return { sessionId: session_id, ws, rec };
  }

  /** One turn: 46 mic frames, playback_done, then end_call. Returns the turn_metrics event. */
  async function runOneTurnAndEnd(
    ws: WebSocket,
    rec: ReturnType<typeof attachWsRecorder>,
  ) {
    const frame = new Uint8Array(640);
    for (let i = 0; i <= 45; i += 1) {
      ws.send(frame, { binary: true });
    }
    await rec.waitForJsonCount(8);
    const audioEnd = rec.jsonEvents.find((e) => e.type === "agent_audio_end");
    if (audioEnd?.type !== "agent_audio_end") {
      throw new Error("no agent_audio_end");
    }
    const rxBytes = rec.binaryFrames.reduce(
      (sum, f) => sum + decodeAgentAudioFrame(f).pcm24k.byteLength,
      0,
    );
    ws.send(
      JSON.stringify({
        type: "playback_done",
        turn_id: audioEnd.turn_id,
        played_ms: rxBytes / 48,
      }),
    );
    await rec.waitForJsonCount(10);
    const metrics = rec.jsonEvents.find((e) => e.type === "turn_metrics");
    if (metrics?.type !== "turn_metrics") {
      throw new Error("no turn_metrics");
    }
    ws.send(JSON.stringify({ type: "end_call" }));
    expect((await rec.closePromise).code).toBe(1000);
    return metrics;
  }

  function tracedOptions() {
    const exporter = new InMemorySpanExporter();
    const tracing = createOtelTracing(
      { exporter: "console", serviceName: "handler-trace-test" },
      { spanProcessor: new SimpleSpanProcessor({ exporter }) },
    );
    const createCallTrace = vi.fn(tracing.createCallTrace);
    return { exporter, tracing, createCallTrace };
  }

  async function waitForCallSpan(exporter: InMemorySpanExporter): Promise<ReadableSpan> {
    await vi.waitFor(
      () => {
        expect(exporter.getFinishedSpans().some((s) => s.name === "call")).toBe(true);
      },
      { timeout: 2000 },
    );
    return exporter.getFinishedSpans().find((s) => s.name === "call")!;
  }

  it("makes one trace for a call: call, turn and stage spans that match turn_metrics", async () => {
    const { exporter, tracing, createCallTrace } = tracedOptions();
    const { sessionId, ws, rec } = await openSession({ createAdapters, createCallTrace });
    const metrics = await runOneTurnAndEnd(ws, rec);
    const call = await waitForCallSpan(exporter);

    expect(createCallTrace).toHaveBeenCalledTimes(1);
    expect(createCallTrace.mock.calls[0]![0].sessionId).toBe(sessionId);
    expect(made.tracingStores).toBe(1);

    const spans = exporter.getFinishedSpans();
    expect(spans.filter((s) => s.name === "call")).toHaveLength(1);
    expect(call.parentSpanContext).toBeUndefined();
    expect(call.attributes).toMatchObject({
      "amadeus.session_id": sessionId,
      "amadeus.end_reason": "user_end_call",
      "amadeus.turn_count": 1,
    });

    const turns = spans.filter((s) => s.name === "turn");
    expect(turns).toHaveLength(1);
    const turn = turns[0]!;
    expect(turn.parentSpanContext?.spanId).toBe(call.spanContext().spanId);
    expect(turn.attributes["amadeus.turn_id"]).toBe(1);
    expect(turn.attributes["amadeus.outcome"]).toBe("ok");

    const traceIds = new Set(spans.map((s) => s.spanContext().traceId));
    expect(traceIds.size).toBe(1);

    const stages = spans.filter((s) => s.name !== "call" && s.name !== "turn");
    const expectedStages = Object.entries(STAGE_FIELDS)
      .filter(([, field]) => metrics[field] !== null)
      .map(([name]) => name)
      .sort();
    expect(stages.map((s) => s.name).sort()).toEqual(expectedStages);
    expect(expectedStages).toEqual(
      expect.arrayContaining(["stt_final", "total", "tts_first_audio", "vad_end"]),
    );
    for (const stage of stages) {
      expect(stage.parentSpanContext?.spanId).toBe(turn.spanContext().spanId);
      const field = STAGE_FIELDS[stage.name as keyof typeof STAGE_FIELDS];
      const expected = metrics[field]!;
      expect(Math.abs(hrToMs(stage.duration) - expected)).toBeLessThanOrEqual(0.01);
    }

    await tracing.shutdown();
  }, CALL_TEST_TIMEOUT_MS);

  it("bad_message: the call span ends with protocol_error and a stage_error event", async () => {
    const { exporter, tracing, createCallTrace } = tracedOptions();
    const { ws, rec } = await openSession({ createAdapters, createCallTrace });
    ws.send("{bad-json");
    expect((await rec.closePromise).code).toBe(1002);
    const call = await waitForCallSpan(exporter);

    expect(call.attributes["amadeus.end_reason"]).toBe("protocol_error");
    expect(call.status.code).toBe(SpanStatusCode.ERROR);
    expect(call.events.map((e) => [e.name, e.attributes])).toEqual([
      [
        "stage_error",
        {
          "amadeus.stage": "protocol",
          "amadeus.code": "bad_message",
          "amadeus.recoverable": false,
        },
      ],
    ]);
    await tracing.shutdown();
  }, CALL_TEST_TIMEOUT_MS);

  it("export off: no createCallTrace means no trace object is made, and the call works", async () => {
    const { ws, rec } = await openSession({ createAdapters });
    const metrics = await runOneTurnAndEnd(ws, rec);
    expect(metrics.outcome).toBe("ok");
    expect(made.tracingStores).toBe(0);
  }, CALL_TEST_TIMEOUT_MS);
});
