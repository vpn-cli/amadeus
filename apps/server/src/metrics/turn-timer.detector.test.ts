import { describe, expect, it } from "vitest";
import { TurnTimer } from "./turn-timer.js";

// Locked test of the verifier (run 20261226-1012-turnrt, subtask S3).
// The turn detector stage: its marks in the turn timer. The turn_metrics event gets no new key.

/**
 * The keys of buildMetrics at the base commit e1488fe (the turn_metrics event with no "type"),
 * plus the 2 start offsets of the approved contract change wfall-4.
 */
const BASE_METRIC_KEYS = [
  "turn_id",
  "t0_seq",
  "vad_end_ms",
  "stt_final_ms",
  "llm_first_token_ms",
  "first_sentence_ms",
  "tool_ms",
  "first_sentence_start_ms",
  "tool_start_ms",
  "ack_audio_ms",
  "tts_first_audio_ms",
  "total_ms",
  "total_client_ms",
  "client_latency_source",
  "detect_to_stop_ms",
  "llm_provider",
  "outcome",
  "interrupted",
].sort();

function plainTurn(timer: TurnTimer): TurnTimer {
  timer.recordMicFrame(10, 200);
  timer.recordVadEnd(1, 10, 776, 576);
  timer.recordSttFinal(1, 856);
  timer.recordLlmFirstToken(1, 956, false);
  timer.recordFirstSentenceToTts(1, 960);
  timer.recordFirstFlushSent(1, 962);
  timer.recordFirstReplySent(1, 1062);
  return timer;
}

describe("TurnTimer.recordTurnDetectorScore", () => {
  it("keeps the newest score call and counts the calls", () => {
    const timer = new TurnTimer();
    timer.recordTurnDetectorScore(1, 1000, 40, 0.8);
    expect(timer.getMarks(1)).toMatchObject({
      tTurnDetector: 1000,
      turnDetectorMs: 40,
      turnDetectorScore: 0.8,
      turnDetectorCalls: 1,
    });
    timer.recordTurnDetectorScore(1, 1100, 20, null);
    expect(timer.getMarks(1)).toMatchObject({
      tTurnDetector: 1100,
      turnDetectorMs: 20,
      turnDetectorScore: null,
      turnDetectorCalls: 2,
    });
  });

  it("a turn with no score call has no detector mark", () => {
    const timer = plainTurn(new TurnTimer());
    expect(timer.getMarks(1)).toMatchObject({
      tTurnDetector: null,
      turnDetectorMs: null,
      turnDetectorScore: null,
      turnDetectorCalls: 0,
    });
  });

  it("the marks of one turn do not change the marks of a different turn", () => {
    const timer = plainTurn(new TurnTimer());
    timer.recordTurnDetectorScore(2, 3000, 15, 0.1);
    expect(timer.getMarks(1)).toMatchObject({ turnDetectorCalls: 0, tTurnDetector: null });
    expect(timer.getMarks(2)).toMatchObject({ turnDetectorCalls: 1, tTurnDetector: 3000 });
  });

  it("buildMetrics gets no new key", () => {
    const withDetector = plainTurn(new TurnTimer());
    withDetector.recordTurnDetectorScore(1, 1000, 40, 0.8);
    withDetector.recordTurnDetectorScore(1, 1100, 20, null);
    const without = plainTurn(new TurnTimer());

    const keysWith = Object.keys(withDetector.buildMetrics(1, "ok", false)).sort();
    const keysWithout = Object.keys(without.buildMetrics(1, "ok", false)).sort();
    expect(keysWith).toEqual(keysWithout);
    expect(keysWith).toEqual(BASE_METRIC_KEYS);
    expect(keysWith.filter((key) => key.includes("detector"))).toEqual([]);
    expect(withDetector.buildMetrics(1, "ok", false)).toEqual(without.buildMetrics(1, "ok", false));
  });
});
