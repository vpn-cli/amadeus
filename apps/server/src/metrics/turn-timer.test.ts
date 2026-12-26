import { describe, expect, it } from "vitest";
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
      first_sentence_start_ms: null,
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
