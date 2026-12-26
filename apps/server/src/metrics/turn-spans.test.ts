import type { TurnOutcome } from "@amadeus/protocol";
import { describe, expect, it } from "vitest";
import {
  buildTurnSpanPlan,
  epochMsToHrTime,
  type SpanSpec,
  type ToolCallMark,
  type TurnSpanInput,
} from "./turn-spans.js";
import { TurnTimer, type TurnMarks } from "./turn-timer.js";

/** Plain turn of turn-timer.test.ts: t0Server 200, first reply frame at 1062. */
function plainTurn(timer = new TurnTimer()): TurnTimer {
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

/** Tool turn of turn-timer.test.ts: t0Server 1000, first reply frame at 1982. */
function toolTurn(timer = new TurnTimer()): TurnTimer {
  timer.recordMicFrame(20, 1000);
  timer.recordVadEnd(2, 20, 1576, 576);
  timer.recordSttFinal(2, 1656);
  timer.recordLlmProvider(2, "fake/model");
  timer.recordLlmToolCall(2, 1756, false);
  timer.recordFirstAckSent(2, 1760);
  timer.recordToolComplete(2, 1776);
  timer.recordLlmFirstToken(2, 1876, true);
  timer.recordFirstSentenceToTts(2, 1880);
  timer.recordFirstFlushSent(2, 1882);
  timer.recordFirstReplySent(2, 1982);
  return timer;
}

function inputFor(
  timer: TurnTimer,
  turnId: number,
  overrides: Partial<TurnSpanInput> = {},
): TurnSpanInput {
  return {
    metrics: timer.buildMetrics(turnId, "ok", false),
    marks: timer.getMarks(turnId),
    endAtMs: 1100,
    toolCalls: [],
    excludeFromHistory: false,
    ...overrides,
  };
}

function byName(plan: { stages: readonly SpanSpec[] }, name: string): SpanSpec {
  const span = plan.stages.find((s) => s.name === name);
  if (!span) {
    throw new Error(`no span ${name}`);
  }
  return span;
}

function hasNoNullAttribute(span: SpanSpec): boolean {
  return Object.values(span.attributes).every(
    (v) => v !== null && v !== undefined,
  );
}

describe("buildTurnSpanPlan", () => {
  const plain = inputFor(plainTurn(), 1);
  const plainPlan = buildTurnSpanPlan(plain);

  it("plain turn gives the 6 stage spans in table order", () => {
    expect(plainPlan.stages.map((s) => s.name)).toEqual([
      "vad_end",
      "stt_final",
      "llm_first_token",
      "first_sentence",
      "tts_first_audio",
      "total",
    ]);
  });

  it.each([
    ["vad_end", "vad_end_ms", 200, 776],
    ["stt_final", "stt_final_ms", 776, 856],
    ["llm_first_token", "llm_first_token_ms", 856, 956],
    ["first_sentence", "first_sentence_ms", 956, 960],
    ["tts_first_audio", "tts_first_audio_ms", 962, 1062],
    ["total", "total_ms", 200, 1062],
  ] as const)(
    "plain turn: %s covers [%s start, end] and its duration equals the field",
    (name, field, start, end) => {
      const span = byName(plainPlan, name);
      expect(span.startMs).toBe(start);
      expect(span.endMs).toBe(end);
      expect(span.endMs - span.startMs).toBe(plain.metrics[field]);
      expect(span.attributes).toEqual({
        "amadeus.turn_id": 1,
        [`amadeus.${field}`]: plain.metrics[field],
        ...(name === "llm_first_token"
          ? { "amadeus.llm_provider": "groq/qwen" }
          : {}),
      });
    },
  );

  it("plain turn: turn span covers t0Server to the end of the flush, isError false", () => {
    expect(plainPlan.turn.name).toBe("turn");
    expect(plainPlan.turn.startMs).toBe(200);
    expect(plainPlan.turn.endMs).toBe(1100);
    expect(plainPlan.isError).toBe(false);
  });

  it("plain turn: turn attributes hold each non-null metrics field and no null value", () => {
    expect(plainPlan.turn.attributes).toEqual({
      "amadeus.turn_id": 1,
      "amadeus.t0_seq": 10,
      "amadeus.vad_end_ms": 576,
      "amadeus.stt_final_ms": 80,
      "amadeus.llm_first_token_ms": 100,
      "amadeus.first_sentence_ms": 4,
      "amadeus.first_sentence_start_ms": 756,
      "amadeus.tts_first_audio_ms": 100,
      "amadeus.total_ms": 862,
      "amadeus.llm_provider": "groq/qwen",
      "amadeus.outcome": "ok",
      "amadeus.interrupted": false,
    });
    for (const span of [plainPlan.turn, ...plainPlan.stages]) {
      expect(hasNoNullAttribute(span)).toBe(true);
    }
  });

  it("tool turn adds tool, ack_audio and one tool_call span for each call", () => {
    const calls: ToolCallMark[] = [
      { callId: "c1", name: "get_order_status", ok: true, durationMs: 12, endMs: 1778 },
      { callId: "c2", name: "get_order_status", ok: false, durationMs: 15, endMs: 1779 },
    ];
    const input = inputFor(toolTurn(), 2, { endAtMs: 2000, toolCalls: calls });
    const plan = buildTurnSpanPlan(input);

    expect(plan.stages.map((s) => s.name)).toEqual([
      "vad_end",
      "stt_final",
      "llm_first_token",
      "tool",
      "first_sentence",
      "ack_audio",
      "tts_first_audio",
      "total",
      "tool_call",
      "tool_call",
    ]);
    const tool = byName(plan, "tool");
    expect([tool.startMs, tool.endMs]).toEqual([1776, 1876]);
    expect(tool.endMs - tool.startMs).toBe(input.metrics.tool_ms);
    const ack = byName(plan, "ack_audio");
    expect([ack.startMs, ack.endMs]).toEqual([1000, 1760]);
    expect(ack.endMs - ack.startMs).toBe(input.metrics.ack_audio_ms);

    const toolCalls = plan.stages.filter((s) => s.name === "tool_call");
    expect(toolCalls.map((s) => [s.startMs, s.endMs])).toEqual([
      [1766, 1778],
      [1764, 1779],
    ]);
    expect(toolCalls[1]!.attributes).toEqual({
      "amadeus.turn_id": 2,
      "amadeus.tool.name": "get_order_status",
      "amadeus.tool.call_id": "c2",
      "amadeus.tool.ok": false,
    });
    expect(plan.turn.startMs).toBe(1000);
    expect(plan.turn.endMs).toBe(2000);
  });

  it("pre-VAD_END failure (all null, t0_seq null) gives no stage span and a zero-length turn", () => {
    const timer = new TurnTimer();
    const plan = buildTurnSpanPlan({
      metrics: timer.buildMetrics(3, "failed", false, { nullT0Seq: true }),
      marks: timer.getMarks(3),
      endAtMs: 5000,
      toolCalls: [],
      excludeFromHistory: false,
    });
    expect(plan.stages).toEqual([]);
    expect([plan.turn.startMs, plan.turn.endMs]).toEqual([5000, 5000]);
    expect(plan.isError).toBe(true);
    expect(plan.turn.attributes).toEqual({
      "amadeus.turn_id": 3,
      "amadeus.outcome": "failed",
      "amadeus.interrupted": false,
    });
  });

  it("marks undefined gives no stage span, also when the metrics have values", () => {
    const plan = buildTurnSpanPlan({ ...plain, marks: undefined });
    expect(plan.stages).toEqual([]);
    expect([plan.turn.startMs, plan.turn.endMs]).toEqual([1100, 1100]);
    expect(plan.turn.attributes["amadeus.total_ms"]).toBe(862);
  });

  const plainMarks = plain.marks!;
  it.each<[string, Partial<TurnMarks>, Partial<TurnSpanInput["metrics"]>, string]>([
    ["end mark missing", { tSttFinal: null }, {}, "stt_final"],
    ["value NaN", {}, { stt_final_ms: Number.NaN }, "stt_final"],
    ["value negative", {}, { first_sentence_ms: -1 }, "first_sentence"],
    ["end mark infinite", { tVadEnd: Number.POSITIVE_INFINITY }, {}, "vad_end"],
  ])("%s gives no span for that stage", (_label, markPatch, metricPatch, missing) => {
    const plan = buildTurnSpanPlan({
      ...plain,
      marks: { ...plainMarks, ...markPatch },
      metrics: { ...plain.metrics, ...metricPatch },
    });
    const names = plan.stages.map((s) => s.name);
    expect(names).not.toContain(missing);
    expect(names).toHaveLength(5);
    for (const span of [plan.turn, ...plan.stages]) {
      expect(hasNoNullAttribute(span)).toBe(true);
      for (const value of Object.values(span.attributes)) {
        expect(typeof value === "number" ? Number.isFinite(value) : true).toBe(true);
      }
    }
  });

  it("turn start is the minimum of t0Server and stage starts; turn end is the maximum of endAtMs and stage ends", () => {
    // A stage that starts before t0Server (turn-id reuse after a barge-in) and a
    // tool call that ends after the flush.
    const plan = buildTurnSpanPlan({
      ...plain,
      marks: { ...plainMarks, tLlmFirstContentOrTool: 150 },
      metrics: { ...plain.metrics, llm_first_token_ms: 10 },
      endAtMs: 1000,
      toolCalls: [{ callId: "c9", name: "t", ok: true, durationMs: 5, endMs: 1200 }],
    });
    expect(plan.turn.startMs).toBe(140);
    expect(plan.turn.endMs).toBe(1200);
  });

  it("uses t0Server only when t0_seq is not null", () => {
    const plan = buildTurnSpanPlan({
      ...plain,
      metrics: { ...plain.metrics, t0_seq: null, vad_end_ms: null, total_ms: null },
    });
    // Earliest remaining stage start: stt_final at 776.
    expect(plan.turn.startMs).toBe(776);
  });

  it.each<[TurnOutcome, boolean]>([
    ["ok", false],
    ["interrupted", false],
    ["aborted", false],
    ["failed", true],
    ["fallback", true],
  ])("outcome %s gives isError %s", (outcome, isError) => {
    const plan = buildTurnSpanPlan({
      ...plain,
      metrics: { ...plain.metrics, outcome },
    });
    expect(plan.isError).toBe(isError);
  });

  it("excludeFromHistory adds amadeus.exclude_from_history", () => {
    const plan = buildTurnSpanPlan({ ...plain, excludeFromHistory: true });
    expect(plan.turn.attributes["amadeus.exclude_from_history"]).toBe(true);
    expect(plainPlan.turn.attributes).not.toHaveProperty(
      "amadeus.exclude_from_history",
    );
  });

  it("llm_first_token has no llm_provider attribute when the provider is null", () => {
    const plan = buildTurnSpanPlan({
      ...plain,
      metrics: { ...plain.metrics, llm_provider: null },
    });
    expect(byName(plan, "llm_first_token").attributes).not.toHaveProperty(
      "amadeus.llm_provider",
    );
  });
});

describe("epochMsToHrTime", () => {
  it.each<[number, [number, number]]>([
    [1_700_000_000_123.5, [1_700_000_000, 123_500_000]],
    [1_700_000_000_000, [1_700_000_000, 0]],
    [0, [0, 0]],
    // Rounding gives 1e9 ns: carry into the seconds.
    [999.9999999, [1, 0]],
    [1_999.9999999, [2, 0]],
  ])("%s ms gives %j", (epochMs, expected) => {
    expect(epochMsToHrTime(epochMs)).toEqual(expected);
  });
});
