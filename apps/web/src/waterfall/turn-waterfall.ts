import type { TurnMetricsEvent, TurnOutcome } from "@amadeus/protocol";

export type WaterfallStage =
  | "vad_end"
  | "stt_final"
  | "llm_first_token"
  | "ack_audio"
  | "tool"
  | "first_sentence"
  | "tts_first_audio"
  | "total"
  | "detect_to_stop";

export type WaterfallField =
  | "vad_end_ms"
  | "stt_final_ms"
  | "llm_first_token_ms"
  | "ack_audio_ms"
  | "tool_ms"
  | "first_sentence_ms"
  | "tts_first_audio_ms"
  | "total_ms"
  | "detect_to_stop_ms";

/**
 * "offset": a time from t0Server to an end mark. "duration": a time between 2 marks.
 */
export type WaterfallBarKind = "offset" | "duration";

/** One bar of the waterfall. startMs and endMs are null when the event does not give the start. */
export interface WaterfallBar {
  readonly stage: WaterfallStage;
  readonly field: WaterfallField;
  readonly label: string;
  readonly kind: WaterfallBarKind;
  readonly valueMs: number;
  readonly startMs: number | null;
  readonly endMs: number | null;
}

/** The bars of one turn, on the time scale of that turn (0 to scaleMs). */
export interface TurnWaterfall {
  readonly turnId: number;
  readonly outcome: TurnOutcome;
  readonly interrupted: boolean;
  readonly llmProvider: string | null;
  readonly bars: readonly WaterfallBar[];
  readonly scaleMs: number;
}

/** The 9 stages in the sequence of the bars. */
export const WATERFALL_STAGE_ORDER: readonly WaterfallStage[] = Object.freeze([
  "vad_end",
  "stt_final",
  "llm_first_token",
  "ack_audio",
  "tool",
  "first_sentence",
  "tts_first_audio",
  "total",
  "detect_to_stop",
]);

/** The text label of each stage. The view shows it next to the bar. */
export const WATERFALL_STAGE_LABELS: Readonly<Record<WaterfallStage, string>> = Object.freeze({
  vad_end: "Wait for end of speech",
  stt_final: "Final transcript",
  llm_first_token: "LLM first token",
  ack_audio: "Ack clip",
  tool: "LLM after tool",
  first_sentence: "First sentence",
  tts_first_audio: "TTS first audio",
  total: "Total to first audio",
  detect_to_stop: "Barge-in stop",
});

const STAGE_FIELDS: Readonly<Record<WaterfallStage, WaterfallField>> = {
  vad_end: "vad_end_ms",
  stt_final: "stt_final_ms",
  llm_first_token: "llm_first_token_ms",
  ack_audio: "ack_audio_ms",
  tool: "tool_ms",
  first_sentence: "first_sentence_ms",
  tts_first_audio: "tts_first_audio_ms",
  total: "total_ms",
  detect_to_stop: "detect_to_stop_ms",
};

const STAGE_KINDS: Readonly<Record<WaterfallStage, WaterfallBarKind>> = {
  vad_end: "offset",
  stt_final: "duration",
  llm_first_token: "duration",
  ack_audio: "offset",
  tool: "duration",
  first_sentence: "duration",
  tts_first_audio: "duration",
  total: "offset",
  detect_to_stop: "duration",
};

function sumOrNull(a: number | null, b: number | null): number | null {
  return a === null || b === null ? null : a + b;
}

/** The start of a bar on the time axis of the turn, or null if the event does not prove it. */
function startOf(stage: WaterfallStage, event: TurnMetricsEvent): number | null {
  switch (stage) {
    case "vad_end":
    case "ack_audio":
    case "total":
      return 0;
    case "stt_final":
      return event.vad_end_ms;
    case "llm_first_token":
      return sumOrNull(event.vad_end_ms, event.stt_final_ms);
    case "tts_first_audio": {
      if (event.total_ms === null || event.tts_first_audio_ms === null) {
        return null;
      }
      const start = event.total_ms - event.tts_first_audio_ms;
      return start < 0 ? null : start;
    }
    case "tool":
      return event.tool_start_ms;
    case "first_sentence":
      return event.first_sentence_start_ms;
    case "detect_to_stop":
      return null;
  }
}

/**
 * Maps one turn_metrics event to the bars of the waterfall. The meaning of each field
 * comes from apps/server/src/metrics/turn-timer.ts (TurnTimer and its TurnTimingEntry marks).
 *
 * (a) An offset is the time from t0Server to the end mark. t0Server is the time when the
 *     server received mic frame t0_seq (recordMicFrame, then recordVadEnd).
 * (b) A duration is the time between 2 marks: the start mark and the end mark.
 *
 * | field | kind | start mark | end mark |
 * | vad_end_ms | offset | t0Server | tVadEnd |
 * | stt_final_ms | duration | tVadEnd | tSttFinal |
 * | llm_first_token_ms | duration | tSttFinal | tLlmFirstContentOrTool |
 * | ack_audio_ms | offset | t0Server | tFirstAckSent |
 * | tool_ms | duration | tToolComplete | tFollowUpFirst |
 * | first_sentence_ms | duration | tLlmFirstContent | tFirstSentence |
 * | tts_first_audio_ms | duration | tFirstFlushSent | tFirstReplySent |
 * | total_ms | offset | t0Server | tFirstReplySent |
 * | detect_to_stop_ms | duration | none | none |
 *
 * The time axis of a turn starts at t0Server (0 ms). The start of each bar:
 * - The 3 offset bars start at 0.
 * - The stt_final bar starts at tVadEnd, thus at vad_end_ms.
 * - The llm_first_token bar starts at tSttFinal, thus at vad_end_ms + stt_final_ms.
 *   If one of the 2 values is null, the bar has no start.
 * (c) The tool bar starts at tool_start_ms (tToolComplete - t0Server). The first_sentence
 *   bar starts at first_sentence_start_ms (tLlmFirstContent - t0Server). The server sets
 *   the 2 fields in TurnTimer.buildMetrics.
 *   - If one of the 2 fields is null (an old event, or a turn with no tool call), that bar
 *     has no start. The function does not derive a start from other fields.
 *   - The detect_to_stop bar has no start (null). detect_to_stop_ms is a time that the client
 *     measured and sent in the interrupt event (recordInterrupt). It has no mark on the time
 *     axis of the server.
 * (d) The tts_first_audio bar starts at total_ms - tts_first_audio_ms. recordFirstReplySent
 *     sets ttsFirstAudioMs and totalMs from the same `at` (tFirstReplySent), so this bar ends
 *     at total_ms. If total_ms is null, or if the result is less than 0, the bar has no start.
 * (e) The function does not use total_client_ms and client_latency_source, because
 *     buildMetrics always sends null for them: the client computes that value itself.
 *     It also does not use t0_seq.
 *
 * A field with the value null gives no bar. The value 0 gives a bar with valueMs 0.
 * scaleMs is the largest (endMs ?? valueMs) of the bars, or 0 if there is no bar.
 * The function is pure: no I/O, no clock, no timer, no random value, and no change of its input.
 */
export function buildTurnWaterfall(event: TurnMetricsEvent): TurnWaterfall {
  const bars: WaterfallBar[] = [];
  for (const stage of WATERFALL_STAGE_ORDER) {
    const field = STAGE_FIELDS[stage];
    const valueMs = event[field];
    if (valueMs === null) {
      continue;
    }
    const startMs = startOf(stage, event);
    bars.push({
      stage,
      field,
      label: WATERFALL_STAGE_LABELS[stage],
      kind: STAGE_KINDS[stage],
      valueMs,
      startMs,
      endMs: startMs === null ? null : startMs + valueMs,
    });
  }
  let scaleMs = 0;
  for (const b of bars) {
    scaleMs = Math.max(scaleMs, b.endMs ?? b.valueMs);
  }
  return {
    turnId: event.turn_id,
    outcome: event.outcome,
    interrupted: event.interrupted,
    llmProvider: event.llm_provider,
    bars,
    scaleMs,
  };
}

/** The part of scaleMs that valueMs is, in percent with 2 decimals, limited to 0 to 100. */
export function toPercent(valueMs: number, scaleMs: number): number {
  if (scaleMs <= 0) {
    return 0;
  }
  const percent = Math.round((valueMs / scaleMs) * 10000) / 100;
  return Math.min(100, Math.max(0, percent));
}

/** A time in milliseconds as text with 1 decimal, for example "590.0 ms". */
export function formatMs(valueMs: number): string {
  return `${valueMs.toFixed(1)} ms`;
}
