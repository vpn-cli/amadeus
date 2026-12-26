import { describe, expect, it } from "vitest";
import { buildTurnSpanPlan, type SpanSpec, type TurnSpanInput } from "./turn-spans.js";
import { TurnTimer } from "./turn-timer.js";

// Locked test of the verifier (run 20261226-1012-turnrt, subtask S3).
// The trace gets a span "turn_detector" for the detector stage.

function plainTurn(timer: TurnTimer): TurnTimer {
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

function toolTurn(timer: TurnTimer): TurnTimer {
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

function inputFor(timer: TurnTimer, turnId: number, overrides: Partial<TurnSpanInput> = {}): TurnSpanInput {
  return {
    metrics: timer.buildMetrics(turnId, "ok", false),
    marks: timer.getMarks(turnId),
    endAtMs: 2000,
    toolCalls: [],
    excludeFromHistory: false,
    ...overrides,
  };
}

function detectorSpans(stages: readonly SpanSpec[]): SpanSpec[] {
  return stages.filter((s) => s.name === "turn_detector");
}

describe("buildTurnSpanPlan: the turn_detector span", () => {
  it("covers the newest score call and has its attributes", () => {
    const timer = plainTurn(new TurnTimer());
    timer.recordTurnDetectorScore(1, 1000, 40, 0.8);
    timer.recordTurnDetectorScore(1, 1100, 20, 0.8);
    const spans = detectorSpans(buildTurnSpanPlan(inputFor(timer, 1)).stages);
    expect(spans).toEqual([
      {
        name: "turn_detector",
        startMs: 1080,
        endMs: 1100,
        attributes: {
          "amadeus.turn_id": 1,
          "amadeus.turn_detector_ms": 20,
          "amadeus.turn_detector_calls": 2,
          "amadeus.turn_detector_score": 0.8,
        },
      },
    ]);
  });

  it("has no score attribute when the newest score is null", () => {
    const timer = plainTurn(new TurnTimer());
    timer.recordTurnDetectorScore(1, 1000, 40, 0.8);
    timer.recordTurnDetectorScore(1, 1100, 20, null);
    const spans = detectorSpans(buildTurnSpanPlan(inputFor(timer, 1)).stages);
    expect(spans).toHaveLength(1);
    expect(spans[0]!.attributes).toEqual({
      "amadeus.turn_id": 1,
      "amadeus.turn_detector_ms": 20,
      "amadeus.turn_detector_calls": 2,
    });
    expect(spans[0]!.attributes).not.toHaveProperty("amadeus.turn_detector_score");
  });

  it("a turn with no detector mark has no turn_detector span and the stage list of today", () => {
    const plan = buildTurnSpanPlan(inputFor(plainTurn(new TurnTimer()), 1));
    expect(detectorSpans(plan.stages)).toEqual([]);
    expect(plan.stages.map((s) => s.name)).toEqual([
      "vad_end",
      "stt_final",
      "llm_first_token",
      "first_sentence",
      "tts_first_audio",
      "total",
    ]);
  });

  it("the span is after the stage spans of today and before the tool_call spans", () => {
    const timer = toolTurn(new TurnTimer());
    timer.recordTurnDetectorScore(2, 1500, 10, 0.9);
    const plan = buildTurnSpanPlan(
      inputFor(timer, 2, {
        toolCalls: [{ callId: "c1", name: "get_order_status", ok: true, durationMs: 12, endMs: 1778 }],
      }),
    );
    expect(plan.stages.map((s) => s.name)).toEqual([
      "vad_end",
      "stt_final",
      "llm_first_token",
      "tool",
      "first_sentence",
      "ack_audio",
      "tts_first_audio",
      "total",
      "turn_detector",
      "tool_call",
    ]);
    const span = detectorSpans(plan.stages)[0]!;
    expect([span.startMs, span.endMs]).toEqual([1490, 1500]);
  });
});
