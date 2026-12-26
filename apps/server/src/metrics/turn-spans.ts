import type { TurnMetricsEvent } from "@amadeus/protocol";
import type { TurnMarks } from "./turn-timer.js";

/**
 * Pure span plan of one turn (P2 traces). Times are monotonic milliseconds of the
 * session clock. No clock, no I/O, no OpenTelemetry import: the call tracer converts
 * the plan to spans.
 */

export type SpanAttributeValue = string | number | boolean;

export interface SpanSpec {
  readonly name: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly attributes: Readonly<Record<string, SpanAttributeValue>>;
}

export interface TurnSpanPlan {
  readonly turn: SpanSpec;
  /**
   * Children of the turn span: stage spans, then the `turn_detector` span if the turn
   * has a detector mark, then one `tool_call` span for each tool call.
   */
  readonly stages: readonly SpanSpec[];
  readonly isError: boolean;
}

export interface ToolCallMark {
  readonly callId: string;
  readonly name: string;
  readonly ok: boolean;
  readonly durationMs: number;
  /** Monotonic time when the trace sink got the stored tool call. */
  readonly endMs: number;
}

export interface TurnSpanInput {
  readonly metrics: Omit<TurnMetricsEvent, "type">;
  readonly marks: TurnMarks | undefined;
  /** Monotonic time of flushTurnMetrics. */
  readonly endAtMs: number;
  readonly toolCalls: readonly ToolCallMark[];
  readonly excludeFromHistory: boolean;
}

type StageField =
  | "vad_end_ms"
  | "stt_final_ms"
  | "llm_first_token_ms"
  | "tool_ms"
  | "first_sentence_ms"
  | "ack_audio_ms"
  | "tts_first_audio_ms"
  | "total_ms";

type StageMark =
  | "tVadEnd"
  | "tSttFinal"
  | "tLlmFirstContentOrTool"
  | "tFollowUpFirst"
  | "tFirstSentence"
  | "tFirstAckSent"
  | "tFirstReplySent";

/**
 * Each stage span covers [end - value, end]. The value and its end mark are recorded
 * with the same `at`, so the span duration equals the turn_metrics field.
 */
const STAGES: ReadonlyArray<{
  readonly name: string;
  readonly field: StageField;
  readonly mark: StageMark;
}> = [
  { name: "vad_end", field: "vad_end_ms", mark: "tVadEnd" },
  { name: "stt_final", field: "stt_final_ms", mark: "tSttFinal" },
  {
    name: "llm_first_token",
    field: "llm_first_token_ms",
    mark: "tLlmFirstContentOrTool",
  },
  { name: "tool", field: "tool_ms", mark: "tFollowUpFirst" },
  { name: "first_sentence", field: "first_sentence_ms", mark: "tFirstSentence" },
  { name: "ack_audio", field: "ack_audio_ms", mark: "tFirstAckSent" },
  {
    name: "tts_first_audio",
    field: "tts_first_audio_ms",
    mark: "tFirstReplySent",
  },
  { name: "total", field: "total_ms", mark: "tFirstReplySent" },
];

const ERROR_OUTCOMES: ReadonlySet<string> = new Set(["failed", "fallback"]);

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isAttributeValue(value: unknown): value is SpanAttributeValue {
  return (
    typeof value === "string" ||
    typeof value === "boolean" ||
    isFiniteNumber(value)
  );
}

/**
 * Builds the turn span and its child spans from the metrics and marks of one turn.
 */
export function buildTurnSpanPlan(input: TurnSpanInput): TurnSpanPlan {
  const { metrics, marks, endAtMs, toolCalls, excludeFromHistory } = input;
  const turnId = metrics.turn_id;
  const stages: SpanSpec[] = [];

  if (marks !== undefined) {
    for (const stage of STAGES) {
      const value = metrics[stage.field];
      const end = marks[stage.mark];
      if (!isFiniteNumber(value) || !isFiniteNumber(end) || value < 0) {
        continue;
      }
      const attributes: Record<string, SpanAttributeValue> = {
        "amadeus.turn_id": turnId,
        [`amadeus.${stage.field}`]: value,
      };
      if (stage.name === "llm_first_token" && metrics.llm_provider !== null) {
        attributes["amadeus.llm_provider"] = metrics.llm_provider;
      }
      stages.push({
        name: stage.name,
        startMs: end - value,
        endMs: end,
        attributes,
      });
    }
  }

  if (
    marks !== undefined &&
    isFiniteNumber(marks.tTurnDetector) &&
    isFiniteNumber(marks.turnDetectorMs) &&
    marks.turnDetectorMs >= 0
  ) {
    const attributes: Record<string, SpanAttributeValue> = {
      "amadeus.turn_id": turnId,
      "amadeus.turn_detector_ms": marks.turnDetectorMs,
      "amadeus.turn_detector_calls": marks.turnDetectorCalls,
    };
    if (isFiniteNumber(marks.turnDetectorScore)) {
      attributes["amadeus.turn_detector_score"] = marks.turnDetectorScore;
    }
    stages.push({
      name: "turn_detector",
      startMs: marks.tTurnDetector - marks.turnDetectorMs,
      endMs: marks.tTurnDetector,
      attributes,
    });
  }

  for (const call of toolCalls) {
    if (
      !isFiniteNumber(call.durationMs) ||
      !isFiniteNumber(call.endMs) ||
      call.durationMs < 0
    ) {
      continue;
    }
    stages.push({
      name: "tool_call",
      startMs: call.endMs - call.durationMs,
      endMs: call.endMs,
      attributes: {
        "amadeus.turn_id": turnId,
        "amadeus.tool.name": call.name,
        "amadeus.tool.call_id": call.callId,
        "amadeus.tool.ok": call.ok,
      },
    });
  }

  const startCandidates = stages.map((s) => s.startMs);
  if (
    metrics.t0_seq !== null &&
    marks !== undefined &&
    isFiniteNumber(marks.t0Server)
  ) {
    startCandidates.push(marks.t0Server);
  }
  const turnEnd = Math.max(endAtMs, ...stages.map((s) => s.endMs));
  const turnStart =
    startCandidates.length > 0
      ? Math.min(turnEnd, ...startCandidates)
      : endAtMs;

  const turnAttributes: Record<string, SpanAttributeValue> = {};
  for (const [field, value] of Object.entries(metrics)) {
    if (isAttributeValue(value)) {
      turnAttributes[`amadeus.${field}`] = value;
    }
  }
  if (excludeFromHistory) {
    turnAttributes["amadeus.exclude_from_history"] = true;
  }

  return {
    turn: {
      name: "turn",
      startMs: turnStart,
      endMs: turnEnd,
      attributes: turnAttributes,
    },
    stages,
    isError: ERROR_OUTCOMES.has(metrics.outcome),
  };
}

/**
 * Converts epoch milliseconds to an OpenTelemetry HrTime tuple [seconds, nanoseconds].
 * Nanoseconds of 1e9 or more after rounding carry into the seconds.
 */
export function epochMsToHrTime(epochMs: number): [number, number] {
  let seconds = Math.floor(epochMs / 1000);
  let nanos = Math.round((epochMs - seconds * 1000) * 1e6);
  if (nanos >= 1e9) {
    seconds += Math.floor(nanos / 1e9);
    nanos %= 1e9;
  }
  return [seconds, nanos];
}
