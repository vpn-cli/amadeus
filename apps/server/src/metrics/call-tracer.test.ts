import { SpanStatusCode, type HrTime } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
  type ReadableSpan,
} from "@opentelemetry/sdk-trace";
import { describe, expect, it, vi } from "vitest";
import { VirtualClock, type Clock } from "../runtime/clock.js";
import type { StoredError } from "../runtime/turn-store.js";
import { OtelCallTracer } from "./call-tracer.js";
import { epochMsToHrTime } from "./turn-spans.js";
import { TurnTimer } from "./turn-timer.js";

const WALL = 1_700_000_000_000;

function setup() {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });
  const tracer = provider.getTracer("@amadeus/server");
  const clock = new VirtualClock(0, WALL);
  return { exporter, tracer, clock };
}

function hrToMs(t: HrTime): number {
  return t[0] * 1000 + t[1] / 1e6;
}

function only(spans: readonly ReadableSpan[], name: string): ReadableSpan {
  const found = spans.filter((s) => s.name === name);
  expect(found).toHaveLength(1);
  return found[0]!;
}

/** Plain turn: t0Server 200, first reply frame at 1062. */
function plainTurn(): TurnTimer {
  const timer = new TurnTimer();
  timer.recordMicFrame(10, 200);
  timer.recordVadEnd(1, 10, 776, 576);
  timer.recordSttFinal(1, 856);
  timer.recordLlmProvider(1, "groq/qwen");
  timer.recordLlmFirstToken(1, 956, false);
  timer.recordFirstSentenceToTts(1, 960);
  timer.recordFirstFlushSent(1, 962);
  timer.recordFirstReplySent(1, 1062);
  return timer;
}

/** Tool turn: t0Server 1000, tool done at 1776, first reply frame at 1982. */
function toolTurn(): TurnTimer {
  const timer = new TurnTimer();
  timer.recordMicFrame(20, 1000);
  timer.recordVadEnd(2, 20, 1576, 576);
  timer.recordSttFinal(2, 1656);
  timer.recordLlmToolCall(2, 1756, false, "fake/model");
  timer.recordFirstAckSent(2, 1760);
  timer.recordToolComplete(2, 1776);
  timer.recordLlmFirstToken(2, 1876, true);
  timer.recordFirstSentenceToTts(2, 1880);
  timer.recordFirstFlushSent(2, 1882);
  timer.recordFirstReplySent(2, 1982);
  return timer;
}

const PLAIN_STAGES = [
  ["vad_end", "vad_end_ms"],
  ["stt_final", "stt_final_ms"],
  ["llm_first_token", "llm_first_token_ms"],
  ["first_sentence", "first_sentence_ms"],
  ["tts_first_audio", "tts_first_audio_ms"],
  ["total", "total_ms"],
] as const;

describe("OtelCallTracer", () => {
  it("makes one trace: root call span, turn span under it, stage spans under the turn", () => {
    const { exporter, tracer, clock } = setup();
    const callTracer = new OtelCallTracer({ tracer, sessionId: "s-1", clock });
    clock.setNow(100);
    callTracer.startCall();

    const timer = plainTurn();
    const metrics = timer.buildMetrics(1, "ok", false);
    clock.setNow(1100);
    callTracer.recordTurn(metrics, timer.getMarks(1), { excludeFromHistory: false });
    clock.setNow(1500);
    callTracer.endCall("user_end_call");

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(8);
    const call = only(spans, "call");
    const turn = only(spans, "turn");
    const traceId = call.spanContext().traceId;
    for (const span of spans) {
      expect(span.spanContext().traceId).toBe(traceId);
      expect(span.instrumentationScope.name).toBe("@amadeus/server");
    }
    expect(call.parentSpanContext).toBeUndefined();
    expect(turn.parentSpanContext?.spanId).toBe(call.spanContext().spanId);

    expect(call.startTime).toEqual(epochMsToHrTime(WALL + 100));
    expect(call.endTime).toEqual(epochMsToHrTime(WALL + 1500));
    expect(call.attributes).toEqual({
      "amadeus.session_id": "s-1",
      "amadeus.end_reason": "user_end_call",
      "amadeus.turn_count": 1,
    });
    expect(call.status.code).toBe(SpanStatusCode.UNSET);

    expect(turn.startTime).toEqual(epochMsToHrTime(WALL + 200));
    expect(turn.endTime).toEqual(epochMsToHrTime(WALL + 1100));
    expect(turn.status.code).toBe(SpanStatusCode.UNSET);
    expect(turn.attributes["amadeus.turn_id"]).toBe(1);
    expect(turn.attributes["amadeus.outcome"]).toBe("ok");

    for (const [name, field] of PLAIN_STAGES) {
      const stage = only(spans, name);
      expect(stage.parentSpanContext?.spanId).toBe(turn.spanContext().spanId);
      expect(hrToMs(stage.duration)).toBeCloseTo(metrics[field]!, 6);
      expect(stage.attributes[`amadeus.${field}`]).toBe(metrics[field]);
    }
    expect(only(spans, "stt_final").startTime).toEqual(epochMsToHrTime(WALL + 776));
    expect(only(spans, "stt_final").endTime).toEqual(epochMsToHrTime(WALL + 856));
    expect(only(spans, "llm_first_token").attributes["amadeus.llm_provider"]).toBe(
      "groq/qwen",
    );
  });

  it("adds tool, ack_audio and tool_call spans under the turn of a tool turn", () => {
    const { exporter, tracer, clock } = setup();
    const callTracer = new OtelCallTracer({ tracer, sessionId: "s-2", clock });
    callTracer.startCall();

    const timer = toolTurn();
    clock.setNow(1778);
    callTracer.recordToolCall({
      turnId: 2,
      callId: "c1",
      name: "get_order_status",
      ok: true,
      durationMs: 12,
    });
    const metrics = timer.buildMetrics(2, "ok", false);
    clock.setNow(2100);
    callTracer.recordTurn(metrics, timer.getMarks(2), { excludeFromHistory: false });

    const spans = exporter.getFinishedSpans();
    const turn = only(spans, "turn");
    const toolCall = only(spans, "tool_call");
    expect(toolCall.parentSpanContext?.spanId).toBe(turn.spanContext().spanId);
    expect(toolCall.startTime).toEqual(epochMsToHrTime(WALL + 1766));
    expect(toolCall.endTime).toEqual(epochMsToHrTime(WALL + 1778));
    expect(toolCall.attributes).toEqual({
      "amadeus.turn_id": 2,
      "amadeus.tool.name": "get_order_status",
      "amadeus.tool.call_id": "c1",
      "amadeus.tool.ok": true,
    });
    expect(hrToMs(only(spans, "tool").duration)).toBeCloseTo(metrics.tool_ms!, 6);
    expect(hrToMs(only(spans, "ack_audio").duration)).toBeCloseTo(
      metrics.ack_audio_ms!,
      6,
    );
    expect(turn.startTime).toEqual(epochMsToHrTime(WALL + 1000));
    expect(turn.endTime).toEqual(epochMsToHrTime(WALL + 2100));

    // The tool calls of a flushed turn are not used again.
    callTracer.recordTurn(metrics, timer.getMarks(2), { excludeFromHistory: false });
    expect(exporter.getFinishedSpans().filter((s) => s.name === "tool_call")).toHaveLength(1);
  });

  it("sets turn status ERROR for outcome failed, with the outcome as the message", () => {
    const { exporter, tracer, clock } = setup();
    const callTracer = new OtelCallTracer({ tracer, sessionId: "s-3", clock });
    callTracer.startCall();
    const timer = new TurnTimer();
    callTracer.recordTurn(
      timer.buildMetrics(1, "failed", false, { nullT0Seq: true }),
      timer.getMarks(1),
      { excludeFromHistory: true },
    );
    const turn = only(exporter.getFinishedSpans(), "turn");
    expect(turn.status).toEqual({ code: SpanStatusCode.ERROR, message: "failed" });
    expect(turn.attributes["amadeus.exclude_from_history"]).toBe(true);
    expect(exporter.getFinishedSpans()).toHaveLength(1);
  });

  it("sets call status ERROR for internal_error and counts the turns", () => {
    const { exporter, tracer, clock } = setup();
    const callTracer = new OtelCallTracer({ tracer, sessionId: "s-4", clock });
    callTracer.startCall();
    const timer = plainTurn();
    callTracer.recordTurn(timer.buildMetrics(1, "ok", false), timer.getMarks(1), {
      excludeFromHistory: false,
    });
    callTracer.recordTurn(timer.buildMetrics(2, "aborted", false), undefined, {
      excludeFromHistory: false,
    });
    callTracer.endCall("internal_error");

    const call = only(exporter.getFinishedSpans(), "call");
    expect(call.status).toEqual({
      code: SpanStatusCode.ERROR,
      message: "internal_error",
    });
    expect(call.attributes["amadeus.turn_count"]).toBe(2);
    expect(call.attributes["amadeus.end_reason"]).toBe("internal_error");
  });

  it("recordError adds a stage_error event with no message text", () => {
    const { exporter, tracer, clock } = setup();
    const callTracer = new OtelCallTracer({ tracer, sessionId: "s-5", clock });
    callTracer.startCall();
    const error: StoredError = {
      turnId: 3,
      stage: "llm",
      code: "llm_timeout",
      message: "secret user words",
      recoverable: true,
      at: WALL + 123.5,
    };
    callTracer.recordError(error);
    callTracer.recordError({ ...error, turnId: null, stage: "protocol", code: "bad_message" });
    callTracer.endCall("protocol_error");

    const call = only(exporter.getFinishedSpans(), "call");
    expect(call.events.map((e) => [e.name, e.attributes, e.time])).toEqual([
      [
        "stage_error",
        {
          "amadeus.stage": "llm",
          "amadeus.code": "llm_timeout",
          "amadeus.recoverable": true,
          "amadeus.turn_id": 3,
        },
        epochMsToHrTime(WALL + 123.5),
      ],
      [
        "stage_error",
        {
          "amadeus.stage": "protocol",
          "amadeus.code": "bad_message",
          "amadeus.recoverable": true,
        },
        epochMsToHrTime(WALL + 123.5),
      ],
    ]);
    expect(
      JSON.stringify({ a: call.attributes, e: call.events, s: call.status }),
    ).not.toContain("secret user words");
    expect(call.status.code).toBe(SpanStatusCode.ERROR);
  });

  it("endCall twice gives one call span and one onEnd call", () => {
    const { exporter, tracer, clock } = setup();
    const onEnd = vi.fn();
    const callTracer = new OtelCallTracer({ tracer, sessionId: "s-6", clock, onEnd });
    callTracer.startCall();
    callTracer.endCall("user_end_call");
    callTracer.endCall("ws_drop");
    expect(exporter.getFinishedSpans().map((s) => s.name)).toEqual(["call"]);
    expect(only(exporter.getFinishedSpans(), "call").attributes["amadeus.end_reason"]).toBe(
      "user_end_call",
    );
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(onEnd).toHaveBeenCalledWith(callTracer);
  });

  it("before startCall and after endCall it makes no span and does not throw", () => {
    const { exporter, tracer, clock } = setup();
    const onEnd = vi.fn();
    const callTracer = new OtelCallTracer({ tracer, sessionId: "s-7", clock, onEnd });
    const timer = plainTurn();
    const metrics = timer.buildMetrics(1, "ok", false);
    const error: StoredError = {
      turnId: null,
      stage: "protocol",
      code: "bad_message",
      message: "x",
      recoverable: false,
      at: WALL,
    };

    expect(() => {
      callTracer.recordToolCall({ turnId: 1, callId: "c", name: "t", ok: true, durationMs: 1 });
      callTracer.recordTurn(metrics, timer.getMarks(1), { excludeFromHistory: false });
      callTracer.recordError(error);
      callTracer.endCall("protocol_error");
      callTracer.startCall();
      callTracer.recordTurn(metrics, timer.getMarks(1), { excludeFromHistory: false });
      callTracer.recordError(error);
    }).not.toThrow();
    expect(exporter.getFinishedSpans()).toEqual([]);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("two call tracers give two trace ids", () => {
    const { exporter, tracer, clock } = setup();
    const a = new OtelCallTracer({ tracer, sessionId: "a", clock });
    const b = new OtelCallTracer({ tracer, sessionId: "b", clock });
    a.startCall();
    b.startCall();
    a.endCall("user_end_call");
    b.endCall("user_end_call");
    const ids = exporter.getFinishedSpans().map((s) => s.spanContext().traceId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("converts marks with the anchor pair read in the constructor", () => {
    const { exporter, tracer } = setup();
    let mono = 5000;
    const clock: Clock = { now: () => mono, wallNow: () => WALL + 42 };
    const callTracer = new OtelCallTracer({ tracer, sessionId: "s-8", clock });
    mono = 5100;
    callTracer.startCall();
    mono = 5300;
    callTracer.endCall("user_end_call");
    const call = only(exporter.getFinishedSpans(), "call");
    expect(call.startTime).toEqual(epochMsToHrTime(WALL + 42 + 100));
    expect(call.endTime).toEqual(epochMsToHrTime(WALL + 42 + 300));
  });
});
