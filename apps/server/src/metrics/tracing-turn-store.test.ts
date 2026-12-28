import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  InMemoryTurnStore,
  type StoredError,
  type StoredTurnMetrics,
} from "../runtime/turn-store.js";
import {
  TracingTurnStore,
  type CallEndReason,
  type CallTraceSink,
  type TraceToolCall,
} from "./tracing-turn-store.js";
import { TurnTimer, type TurnMarks } from "./turn-timer.js";

type SinkCall =
  | { readonly kind: "startCall" }
  | { readonly kind: "recordToolCall"; readonly call: TraceToolCall }
  | {
      readonly kind: "recordTurn";
      readonly metrics: StoredTurnMetrics;
      readonly marks: TurnMarks | undefined;
      readonly excludeFromHistory: boolean;
      readonly innerMetricsCount: number;
    }
  | { readonly kind: "recordError"; readonly error: StoredError }
  | { readonly kind: "endCall"; readonly reason: CallEndReason };

class RecorderSink implements CallTraceSink {
  readonly calls: SinkCall[] = [];
  constructor(private readonly inner: InMemoryTurnStore) {}
  startCall(): void {
    this.calls.push({ kind: "startCall" });
  }
  recordToolCall(call: TraceToolCall): void {
    this.calls.push({ kind: "recordToolCall", call });
  }
  recordTurn(
    metrics: StoredTurnMetrics,
    marks: TurnMarks | undefined,
    options: { readonly excludeFromHistory: boolean },
  ): void {
    this.calls.push({
      kind: "recordTurn",
      metrics,
      marks,
      excludeFromHistory: options.excludeFromHistory,
      innerMetricsCount: this.inner.metrics.length,
    });
  }
  recordError(error: StoredError): void {
    this.calls.push({ kind: "recordError", error });
  }
  endCall(reason: CallEndReason): void {
    this.calls.push({ kind: "endCall", reason });
  }
}

class ThrowingSink implements CallTraceSink {
  startCall(): void {
    throw new Error("startCall");
  }
  recordToolCall(): void {
    throw new Error("recordToolCall");
  }
  recordTurn(): void {
    throw new Error("recordTurn");
  }
  recordError(): void {
    throw new Error("recordError");
  }
  endCall(): void {
    throw new Error("endCall");
  }
}

function makeLog() {
  return { warn: vi.fn() };
}

function timerWithTurn(): TurnTimer {
  const timer = new TurnTimer();
  timer.recordMicFrame(10, 200);
  timer.recordVadEnd(1, 10, 776, 576);
  timer.recordSttFinal(1, 856);
  timer.recordLlmFirstToken(1, 956, false);
  timer.recordFirstSentenceToTts(1, 960);
  timer.recordFirstFlushSent(1, 962);
  timer.recordFirstReplySent(1, 1062);
  return timer;
}

const TOOL_CALL = {
  turnId: 1,
  callId: "call-1",
  name: "get_order_status",
  argsJson: '{"order_id":"1042"}',
  resultJson: '{"status":"shipped"}',
  ok: true,
  durationMs: 12,
  createdAt: 1_700_000_000_500,
} as const;

const ERROR: StoredError = {
  turnId: 1,
  stage: "llm",
  code: "llm_timeout",
  message: "user text must not reach the trace",
  recoverable: true,
  at: 1_700_000_000_900,
};

describe("TracingTurnStore", () => {
  it("delegates every TurnStore method to the inner store and sends the facts to the sink in order", () => {
    const inner = new InMemoryTurnStore();
    const sink = new RecorderSink(inner);
    const timer = timerWithTurn();
    const store = new TracingTurnStore({
      inner,
      sink,
      turnTimer: timer,
      log: makeLog(),
    });

    store.createSession({ timezone: "UTC", startedAt: 1_700_000_000_000 });
    store.upsertUserTurn(1, "Where is order 1042?", 1_700_000_000_100);
    store.enqueueToolCall(TOOL_CALL);
    store.commitAgentTurn({
      turnId: 1,
      text: "It shipped.",
      ackText: "",
      replyText: "It shipped.",
      playedMs: 900,
      interrupted: false,
      heardEstimated: false,
      createdAt: 1_700_000_000_700,
    });
    const metrics = timer.buildMetrics(1, "ok", false);
    store.flushTurnMetrics(metrics, { excludeFromHistory: false });
    store.updateClientLatency(1, 950, "outputLatency");
    store.storeClipTurn({
      turnId: 2,
      clip: "goodbye",
      text: "Goodbye.",
      createdAt: 1_700_000_000_800,
    });
    store.persistError(ERROR);
    store.persistSessionEnd("user_end_call", 1_700_000_001_000);

    expect(inner.turns.map((t) => [t.turnId, t.role, t.kind])).toEqual([
      [1, "user", "reply"],
      [1, "agent", "reply"],
      [2, "agent", "clip"],
    ]);
    expect(inner.toolCalls).toEqual([TOOL_CALL]);
    expect(inner.metrics).toEqual([
      { ...metrics, total_client_ms: 950, client_latency_source: "outputLatency" },
    ]);
    expect(inner.errors).toEqual([ERROR]);
    expect(inner.sessionEnd).toEqual({
      reason: "user_end_call",
      at: 1_700_000_001_000,
    });
    expect(store.getLlmHistory()).toEqual(inner.getLlmHistory());
    expect(store.getLlmHistory(1)).toEqual(inner.getLlmHistory(1));
    expect(store.getLlmHistory().length).toBeGreaterThan(0);
    expect(store.hasInterruptedReply()).toBe(false);
    inner.commitAgentTurn({
      turnId: 3,
      text: "It should...",
      ackText: "",
      replyText: "It should...",
      playedMs: 80,
      interrupted: true,
      heardEstimated: true,
      createdAt: 1_700_000_001_100,
    });
    expect(store.hasInterruptedReply()).toBe(true);

    expect(sink.calls).toEqual([
      { kind: "startCall" },
      {
        kind: "recordToolCall",
        call: {
          turnId: 1,
          callId: "call-1",
          name: "get_order_status",
          ok: true,
          durationMs: 12,
        },
      },
      {
        kind: "recordTurn",
        metrics,
        marks: timer.getMarks(1),
        excludeFromHistory: false,
        innerMetricsCount: 1,
      },
      { kind: "recordError", error: ERROR },
      { kind: "endCall", reason: "user_end_call" },
    ]);
  });

  it("gives excludeFromHistory to the sink; a missing option counts as false", () => {
    const inner = new InMemoryTurnStore();
    const sink = new RecorderSink(inner);
    const timer = new TurnTimer();
    const store = new TracingTurnStore({ inner, sink, turnTimer: timer, log: makeLog() });

    store.flushTurnMetrics(timer.buildMetrics(4, "failed", false), {
      excludeFromHistory: true,
    });
    store.flushTurnMetrics(timer.buildMetrics(5, "ok", false));

    const turns = sink.calls.filter((c) => c.kind === "recordTurn");
    expect(turns.map((c) => [c.metrics.turn_id, c.excludeFromHistory, c.marks])).toEqual([
      [4, true, undefined],
      [5, false, undefined],
    ]);
  });

  it("forwards createSession when the inner store has it, and works when it does not", () => {
    const created: unknown[] = [];
    class SessionStore extends InMemoryTurnStore {
      createSession(params: { readonly timezone: string; readonly startedAt: number }): void {
        created.push(params);
      }
    }
    const withSession = new SessionStore();
    const sinkA = new RecorderSink(withSession);
    new TracingTurnStore({
      inner: withSession,
      sink: sinkA,
      turnTimer: new TurnTimer(),
      log: makeLog(),
    }).createSession({ timezone: "Asia/Kolkata", startedAt: 5 });
    expect(created).toEqual([{ timezone: "Asia/Kolkata", startedAt: 5 }]);
    expect(sinkA.calls).toEqual([{ kind: "startCall" }]);

    const plain = new InMemoryTurnStore();
    const sinkB = new RecorderSink(plain);
    expect(() =>
      new TracingTurnStore({
        inner: plain,
        sink: sinkB,
        turnTimer: new TurnTimer(),
        log: makeLog(),
      }).createSession({ timezone: "UTC", startedAt: 6 }),
    ).not.toThrow();
    expect(sinkB.calls).toEqual([{ kind: "startCall" }]);
  });

  it("a sink that throws does not break the inner write and logs trace_record_failed", () => {
    const inner = new InMemoryTurnStore();
    const log = makeLog();
    const timer = timerWithTurn();
    const store = new TracingTurnStore({
      inner,
      sink: new ThrowingSink(),
      turnTimer: timer,
      log,
    });

    expect(() => {
      store.createSession({ timezone: "UTC", startedAt: 1 });
      store.enqueueToolCall(TOOL_CALL);
      store.flushTurnMetrics(timer.buildMetrics(1, "ok", false));
      store.persistError(ERROR);
      store.persistSessionEnd("internal_error", 2);
    }).not.toThrow();

    expect(inner.toolCalls).toHaveLength(1);
    expect(inner.metrics).toHaveLength(1);
    expect(inner.errors).toHaveLength(1);
    expect(inner.sessionEnd).toEqual({ reason: "internal_error", at: 2 });
    expect(log.warn).toHaveBeenCalledTimes(5);
    for (const [obj, msg] of log.warn.mock.calls) {
      expect(msg).toBe("trace_record_failed");
      expect((obj as { err: unknown }).err).toBeInstanceOf(Error);
    }
  });
});

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Matches a static or dynamic import (or re-export) of an @opentelemetry/ package. */
const OTEL_IMPORT =
  /(?:^|\n)\s*(?:import|export)\b[^;]*?["']@opentelemetry\/[^"']*["']|\bimport\s*\(\s*["']@opentelemetry\/|\brequire\s*\(\s*["']@opentelemetry\//;

/**
 * Matches a static import or re-export that loads otel-tracing.js at run time. A type-only
 * import is erased (verbatimModuleSyntax), and a dynamic import() is allowed.
 */
const OTEL_TRACING_STATIC_LOAD =
  /(?:^|\n)\s*(?:import(?!\s+type\b)|export(?!\s+type\b))\b[^;(]*?["'][./]*(?:metrics\/)?otel-tracing\.js["']/;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...sourceFiles(path));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(path);
    }
  }
  return out;
}

describe("OpenTelemetry import guard (export off means no OpenTelemetry module)", () => {
  /** Files on the path that runs when the export is off. */
  const OFF_PATH_FILES = [
    "agent/handler.ts",
    "main.ts",
    "metrics/tracing-turn-store.ts",
    "metrics/turn-spans.ts",
    "metrics/turn-timer.ts",
    "metrics/trace-config.ts",
  ];
  const OTEL_FILES = ["metrics/call-tracer.ts", "metrics/otel-tracing.ts"];

  it.each(OFF_PATH_FILES)("%s exists and has no @opentelemetry/ import", (file) => {
    const path = join(SRC_DIR, file);
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf8")).not.toMatch(OTEL_IMPORT);
  });

  it("only metrics/otel-tracing.ts and metrics/call-tracer.ts import @opentelemetry/", () => {
    const importers = sourceFiles(SRC_DIR)
      .filter((path) => OTEL_IMPORT.test(readFileSync(path, "utf8")))
      .map((path) => relative(SRC_DIR, path).split("\\").join("/"));
    for (const file of importers) {
      expect(OTEL_FILES).toContain(file);
    }
  });

  it("the OpenTelemetry files exist and have no URL literal", () => {
    for (const file of OTEL_FILES) {
      const path = join(SRC_DIR, file);
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, "utf8")).not.toMatch(/https?:\/\//);
    }
  });

  it("only otel-tracing.ts imports call-tracer.js, and otel-tracing.js is loaded only with a dynamic import", () => {
    for (const path of sourceFiles(SRC_DIR)) {
      const file = relative(SRC_DIR, path).split("\\").join("/");
      const text = readFileSync(path, "utf8");
      if (/["'][./]*(?:metrics\/)?call-tracer\.js["']/.test(text)) {
        expect(file).toBe("metrics/otel-tracing.ts");
      }
      expect(text, file).not.toMatch(OTEL_TRACING_STATIC_LOAD);
    }
  });

  it("the guard pattern finds static, type-only and dynamic imports", () => {
    expect('import { trace } from "@opentelemetry/api";').toMatch(OTEL_IMPORT);
    expect('import type {\n  Span,\n} from "@opentelemetry/api";').toMatch(OTEL_IMPORT);
    expect('export * from "@opentelemetry/sdk-trace";').toMatch(OTEL_IMPORT);
    expect('const m = await import("@opentelemetry/sdk-trace");').toMatch(OTEL_IMPORT);
    expect('const m = await import("./metrics/otel-tracing.js");').not.toMatch(OTEL_IMPORT);
    expect("// no OpenTelemetry import here").not.toMatch(OTEL_IMPORT);

    expect('import { createOtelTracing } from "./metrics/otel-tracing.js";').toMatch(
      OTEL_TRACING_STATIC_LOAD,
    );
    expect('import "./otel-tracing.js";').toMatch(OTEL_TRACING_STATIC_LOAD);
    expect('export { x } from "./otel-tracing.js";').toMatch(OTEL_TRACING_STATIC_LOAD);
    expect('import type { OtelTracing } from "./metrics/otel-tracing.js";').not.toMatch(
      OTEL_TRACING_STATIC_LOAD,
    );
    expect('  const m = await import("./metrics/otel-tracing.js");').not.toMatch(
      OTEL_TRACING_STATIC_LOAD,
    );
  });
});
