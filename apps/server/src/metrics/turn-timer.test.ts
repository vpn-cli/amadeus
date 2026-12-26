import { describe, expect, it } from "vitest";
import type { TurnMetricsEvent, TurnOutcome } from "@amadeus/protocol";
import { TurnTimer } from "./turn-timer.js";

describe("TurnTimer", () => {
  it("computes stage metrics for a plain turn from t0_seq to sink reply send", () => {
    const timer = new TurnTimer();
    timer.recordMicFrame(10, 200);
    timer.recordVadEnd(1, 10, 776, 576);
    timer.recordSttFinal(1, 856);
    timer.recordLlmProvider(1, "groq/qwen");
    timer.recordLlmFirstToken(1, 956, false);
    timer.recordFirstSentenceToTts(1, 960);
    timer.recordFirstFlushSent(1, 962);
    timer.recordFirstReplySent(1, 1062);

    expect(timer.buildMetrics(1, "ok", false)).toEqual({
      turn_id: 1,
      t0_seq: 10,
      vad_end_ms: 576,
      stt_final_ms: 80,
      llm_first_token_ms: 100,
      first_sentence_ms: 4,
      tool_ms: null,
      first_sentence_start_ms: 756,
      tool_start_ms: null,
      ack_audio_ms: null,
      tts_first_audio_ms: 100,
      total_ms: 862,
      total_client_ms: null,
      client_latency_source: null,
      detect_to_stop_ms: null,
      llm_provider: "groq/qwen",
      outcome: "ok",
      interrupted: false,
    });
  });

  it("computes tool_ms, ack_audio_ms, and excludes ack from tts_first_audio_ms/total_ms", () => {
    const timer = new TurnTimer();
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

    const metrics = timer.buildMetrics(2, "ok", false);
    expect(metrics.ack_audio_ms).toBe(760);
    expect(metrics.tool_ms).toBe(100);
    expect(metrics.tts_first_audio_ms).toBe(100);
    expect(metrics.total_ms).toBe(982);
  });

  it("supports nullT0Seq for pre-VAD_END failures", () => {
    const timer = new TurnTimer();
    const metrics = timer.buildMetrics(3, "failed", false, { nullT0Seq: true });
    expect(metrics.t0_seq).toBeNull();
    expect(metrics.vad_end_ms).toBeNull();
    expect(metrics.outcome).toBe("failed");
  });

  it("tracks median of last 5 WS RTT samples and falls back to wsRttCapMs", () => {
    const timer = new TurnTimer();
    expect(timer.getWsRttMs(300)).toBe(300);

    for (const rtt of [100, 40, 20, 80, 60, 200]) {
      timer.recordWsRtt(rtt);
    }
    // Window of last 5: [40, 20, 80, 60, 200] -> sorted [20, 40, 60, 80, 200] -> median 60
    expect(timer.getWsRttMs(300)).toBe(60);
  });

  it("includes detect_to_stop_ms only when interrupted is true", () => {
    const timer = new TurnTimer();
    timer.recordMicFrame(10, 200);
    timer.recordVadEnd(1, 10, 776, 576);
    timer.recordInterrupt(1, 12.4);

    expect(timer.buildMetrics(1, "ok", false).detect_to_stop_ms).toBeNull();
    expect(
      timer.buildMetrics(1, "interrupted", true).detect_to_stop_ms,
    ).toBe(12.4);
  });

  it("keeps llm_provider from the first LLM phase and ignores follow-up updates (D2)", () => {
    const timer = new TurnTimer();
    timer.recordMicFrame(10, 200);
    timer.recordVadEnd(1, 10, 776, 576);
    timer.recordSttFinal(1, 856);
    timer.recordLlmToolCall(1, 956, false, "groq:openai/gpt-oss-120b");
    timer.recordToolComplete(1, 960);
    timer.recordLlmFirstToken(1, 1100, true, "groq:qwen/qwen3.8-27b");

    const metrics = timer.buildMetrics(1, "ok", false);
    expect(metrics.llm_provider).toBe("groq:openai/gpt-oss-120b");
    expect(metrics.llm_first_token_ms).toBe(100);
    expect(metrics.tool_ms).toBe(140);
  });

  it("keeps the end mark of each stage for a plain turn and a tool turn (P2 traces)", () => {
    const timer = new TurnTimer();
    timer.recordMicFrame(10, 200);
    timer.recordVadEnd(1, 10, 776, 576);
    timer.recordSttFinal(1, 856);
    timer.recordLlmFirstToken(1, 956, false);
    timer.recordFirstSentenceToTts(1, 960);
    timer.recordFirstFlushSent(1, 962);
    timer.recordFirstReplySent(1, 1062);

    const plain = timer.getMarks(1)!;
    const plainMetrics = timer.buildMetrics(1, "ok", false);
    expect(plain).toMatchObject({
      t0Server: 200,
      tVadEnd: 776,
      tSttFinal: 856,
      tLlmFirstContentOrTool: 956,
      tFollowUpFirst: null,
      tFirstSentence: 960,
      tFirstAckSent: null,
      tFirstReplySent: 1062,
    });
    // End mark minus the metric value gives the start of the stage.
    expect(plain.tFirstReplySent! - plainMetrics.total_ms!).toBe(200);
    expect(plain.tFirstReplySent! - plainMetrics.tts_first_audio_ms!).toBe(962);
    expect(plain.tFirstSentence! - plainMetrics.first_sentence_ms!).toBe(956);

    timer.recordMicFrame(20, 1000);
    timer.recordVadEnd(2, 20, 1576, 576);
    timer.recordSttFinal(2, 1656);
    timer.recordLlmToolCall(2, 1756, false);
    timer.recordFirstAckSent(2, 1760);
    timer.recordToolComplete(2, 1776);
    timer.recordLlmFirstToken(2, 1876, true);
    timer.recordFirstSentenceToTts(2, 1880);
    timer.recordFirstFlushSent(2, 1882);
    timer.recordFirstReplySent(2, 1982);

    const tool = timer.getMarks(2)!;
    const toolMetrics = timer.buildMetrics(2, "ok", false);
    expect(tool).toMatchObject({
      tLlmFirstContentOrTool: 1756,
      tFollowUpFirst: 1876,
      tFirstSentence: 1880,
      tFirstAckSent: 1760,
      tFirstReplySent: 1982,
    });
    expect(tool.tFollowUpFirst! - toolMetrics.tool_ms!).toBe(1776);
    expect(tool.tFirstAckSent! - toolMetrics.ack_audio_ms!).toBe(1000);
    expect(tool.tFirstReplySent! - toolMetrics.total_ms!).toBe(1000);

    // A second reply frame does not move the end mark.
    timer.recordFirstReplySent(2, 2500);
    expect(timer.getMarks(2)!.tFirstReplySent).toBe(1982);
  });

  it("getMarks returns undefined for an unknown turn and returns a copy", () => {
    const timer = new TurnTimer();
    expect(timer.getMarks(7)).toBeUndefined();

    timer.recordMicFrame(10, 200);
    timer.recordVadEnd(7, 10, 776, 576);
    const snapshot = timer.getMarks(7)!;
    expect(snapshot.tSttFinal).toBeNull();

    timer.recordSttFinal(7, 856);
    expect(snapshot.tSttFinal).toBeNull();
    expect(timer.getMarks(7)!.tSttFinal).toBe(856);
    expect(timer.getMarks(7)).not.toBe(timer.getMarks(7));
  });
});

type OffsetFields = Pick<
  TurnMetricsEvent,
  "first_sentence_start_ms" | "tool_start_ms"
>;
type OtherFields = Partial<
  Pick<
    TurnMetricsEvent,
    "tool_ms" | "first_sentence_ms" | "detect_to_stop_ms"
  >
>;

interface OffsetRow {
  readonly name: string;
  readonly turnId: number;
  readonly calls: (timer: TurnTimer) => void;
  readonly outcome: TurnOutcome;
  readonly interrupted: boolean;
  readonly nullT0Seq?: boolean;
  readonly expected: OffsetFields;
  readonly other: OtherFields;
}

/** The calls of a tool turn (row 2) for a turn id, with the tool complete marks that a row gives. */
function toolTurnCalls(
  turnId: number,
  toolCompleteAt: readonly number[],
  withMicFrame = true,
): (timer: TurnTimer) => void {
  return (timer) => {
    const t0Seq = turnId * 10;
    if (withMicFrame) {
      timer.recordMicFrame(t0Seq, 1000);
    }
    timer.recordVadEnd(turnId, t0Seq, 1576, 576);
    timer.recordSttFinal(turnId, 1656);
    timer.recordLlmToolCall(turnId, 1756, false);
    timer.recordFirstAckSent(turnId, 1760);
    for (const at of toolCompleteAt) {
      timer.recordToolComplete(turnId, at);
    }
    timer.recordLlmFirstToken(turnId, 1876, true);
    timer.recordFirstSentenceToTts(turnId, 1880);
    timer.recordFirstFlushSent(turnId, 1882);
    timer.recordFirstReplySent(turnId, 1982);
  };
}

/** Asserts one value with toBe for a number and toBeNull for null. */
function expectExact(actual: number | null, expected: number | null): void {
  if (expected === null) {
    expect(actual).toBeNull();
  } else {
    expect(actual).toBe(expected);
  }
}

describe("start offsets of the turn_metrics event", () => {
  const offsetRows: readonly OffsetRow[] = [
    {
      name: "plain turn",
      turnId: 1,
      calls: (timer) => {
        timer.recordMicFrame(10, 200);
        timer.recordVadEnd(1, 10, 776, 576);
        timer.recordSttFinal(1, 856);
        timer.recordLlmFirstToken(1, 956, false);
        timer.recordFirstSentenceToTts(1, 960);
        timer.recordFirstFlushSent(1, 962);
        timer.recordFirstReplySent(1, 1062);
      },
      outcome: "ok",
      interrupted: false,
      expected: { first_sentence_start_ms: 756, tool_start_ms: null },
      other: {},
    },
    {
      name: "tool turn",
      turnId: 2,
      calls: toolTurnCalls(2, [1776]),
      outcome: "ok",
      interrupted: false,
      expected: { first_sentence_start_ms: 876, tool_start_ms: 776 },
      other: { tool_ms: 100 },
    },
    {
      name: "barge-in after the first audio",
      turnId: 3,
      calls: (timer) => {
        timer.recordMicFrame(30, 5000);
        timer.recordVadEnd(3, 30, 5576, 576);
        timer.recordSttFinal(3, 5656);
        timer.recordLlmFirstToken(3, 5756, false);
        timer.recordFirstSentenceToTts(3, 5760);
        timer.recordFirstFlushSent(3, 5762);
        timer.recordFirstReplySent(3, 5862);
        timer.recordInterrupt(3, 12.4);
      },
      outcome: "interrupted",
      interrupted: true,
      expected: { first_sentence_start_ms: 756, tool_start_ms: null },
      other: { detect_to_stop_ms: 12.4 },
    },
    {
      name: "barge-in before the first content",
      turnId: 4,
      calls: (timer) => {
        timer.recordMicFrame(40, 7000);
        timer.recordVadEnd(4, 40, 7576, 576);
        timer.recordSttFinal(4, 7656);
        timer.recordInterrupt(4, 9.5);
      },
      outcome: "interrupted",
      interrupted: true,
      expected: { first_sentence_start_ms: null, tool_start_ms: null },
      other: {},
    },
    {
      name: "barge-in after the tool, before the follow-up",
      turnId: 5,
      calls: (timer) => {
        timer.recordMicFrame(50, 9000);
        timer.recordVadEnd(5, 50, 9576, 576);
        timer.recordSttFinal(5, 9656);
        timer.recordLlmToolCall(5, 9756, false);
        timer.recordFirstAckSent(5, 9760);
        timer.recordToolComplete(5, 9776);
        timer.recordInterrupt(5, 7.25);
      },
      outcome: "interrupted",
      interrupted: true,
      expected: { first_sentence_start_ms: null, tool_start_ms: 776 },
      other: { tool_ms: null },
    },
    {
      name: "two tool rounds",
      turnId: 6,
      calls: (timer) => {
        timer.recordMicFrame(60, 1000);
        timer.recordVadEnd(6, 60, 1576, 576);
        timer.recordSttFinal(6, 1656);
        timer.recordLlmToolCall(6, 1756, false);
        timer.recordToolComplete(6, 1776);
        timer.recordLlmToolCall(6, 1876, true);
        timer.recordToolComplete(6, 1900);
        timer.recordLlmFirstToken(6, 2000, true);
        timer.recordFirstSentenceToTts(6, 2004);
        timer.recordFirstFlushSent(6, 2006);
        timer.recordFirstReplySent(6, 2106);
      },
      outcome: "ok",
      interrupted: false,
      // The tool bar starts at the mark that tool_ms used (776), not at the second round (900).
      expected: { first_sentence_start_ms: 1000, tool_start_ms: 776 },
      other: { tool_ms: 100 },
    },
    {
      name: "two tool calls in one round",
      turnId: 7,
      calls: toolTurnCalls(7, [1770, 1776]),
      outcome: "ok",
      interrupted: false,
      expected: { first_sentence_start_ms: 876, tool_start_ms: 776 },
      other: { tool_ms: 100 },
    },
    {
      name: "no mic frame for t0_seq",
      turnId: 8,
      calls: toolTurnCalls(8, [1776], false),
      outcome: "ok",
      interrupted: false,
      expected: { first_sentence_start_ms: null, tool_start_ms: null },
      other: { tool_ms: 100, first_sentence_ms: 4 },
    },
    {
      name: "unknown turn with nullT0Seq",
      turnId: 9,
      calls: () => {},
      outcome: "failed",
      interrupted: false,
      nullT0Seq: true,
      expected: { first_sentence_start_ms: null, tool_start_ms: null },
      other: {},
    },
  ];

  it.each(offsetRows)(
    "$name",
    ({ turnId, calls, outcome, interrupted, nullT0Seq, expected, other }) => {
      const timer = new TurnTimer();
      calls(timer);
      const metrics = timer.buildMetrics(
        turnId,
        outcome,
        interrupted,
        nullT0Seq === true ? { nullT0Seq: true } : undefined,
      );

      expectExact(metrics.first_sentence_start_ms, expected.first_sentence_start_ms);
      expectExact(metrics.tool_start_ms, expected.tool_start_ms);
      for (const [field, value] of Object.entries(other) as [
        keyof OtherFields,
        number | null,
      ][]) {
        expectExact(metrics[field], value);
      }
    },
  );
});
