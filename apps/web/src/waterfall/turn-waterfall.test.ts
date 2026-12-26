// @vitest-environment node
import { TurnMetricsEventSchema, type TurnMetricsEvent } from "@amadeus/protocol";
import { describe, expect, it } from "vitest";
import {
  ALL_NULL_TURN,
  INTERRUPTED_TURN,
  INTERRUPTED_TURN_WITH_OFFSETS,
  NULL_STAGES_TURN,
  PLAIN_TURN,
  PLAIN_TURN_WITH_OFFSETS,
  TOOL_TURN,
  TOOL_TURN_WITH_OFFSETS,
} from "./fixtures.js";
import {
  WATERFALL_STAGE_LABELS,
  WATERFALL_STAGE_ORDER,
  buildTurnWaterfall,
  formatMs,
  toPercent,
  type WaterfallBar,
  type WaterfallBarKind,
  type WaterfallField,
  type WaterfallStage,
} from "./turn-waterfall.js";

// The STAGE TABLE of the plan (run 20261225-0801-wfall, subtask S1).
const STAGE_TABLE: Readonly<
  Record<
    WaterfallStage,
    { readonly field: WaterfallField; readonly kind: WaterfallBarKind; readonly label: string }
  >
> = {
  vad_end: { field: "vad_end_ms", kind: "offset", label: "Wait for end of speech" },
  stt_final: { field: "stt_final_ms", kind: "duration", label: "Final transcript" },
  llm_first_token: { field: "llm_first_token_ms", kind: "duration", label: "LLM first token" },
  ack_audio: { field: "ack_audio_ms", kind: "offset", label: "Ack clip" },
  tool: { field: "tool_ms", kind: "duration", label: "LLM after tool" },
  first_sentence: { field: "first_sentence_ms", kind: "duration", label: "First sentence" },
  tts_first_audio: { field: "tts_first_audio_ms", kind: "duration", label: "TTS first audio" },
  total: { field: "total_ms", kind: "offset", label: "Total to first audio" },
  detect_to_stop: { field: "detect_to_stop_ms", kind: "duration", label: "Barge-in stop" },
};

function bar(
  stage: WaterfallStage,
  valueMs: number,
  startMs: number | null,
  endMs: number | null,
): WaterfallBar {
  const row = STAGE_TABLE[stage];
  return { stage, field: row.field, label: row.label, kind: row.kind, valueMs, startMs, endMs };
}

function stagesOf(event: TurnMetricsEvent): WaterfallStage[] {
  return buildTurnWaterfall(event).bars.map((b) => b.stage);
}

describe("buildTurnWaterfall (stage table)", () => {
  it("exports the 9 stages in the sequence of the stage table, with their labels", () => {
    expect(WATERFALL_STAGE_ORDER).toEqual([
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
    expect(WATERFALL_STAGE_LABELS).toEqual({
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
  });

  it("has fixtures with the values of the plan, and each fixture passes TurnMetricsEventSchema.parse", () => {
    const base = { type: "turn_metrics", total_client_ms: null, client_latency_source: null };
    expect(PLAIN_TURN).toEqual({
      ...base,
      turn_id: 1,
      t0_seq: 142,
      vad_end_ms: 590,
      stt_final_ms: 106.5,
      llm_first_token_ms: 392.5,
      first_sentence_ms: 0,
      tool_ms: null,
      first_sentence_start_ms: null,
      tool_start_ms: null,
      ack_audio_ms: null,
      tts_first_audio_ms: 102,
      total_ms: 1191,
      detect_to_stop_ms: null,
      llm_provider: "fake:plain-model",
      outcome: "ok",
      interrupted: false,
    });
    expect(TOOL_TURN).toEqual({
      ...base,
      turn_id: 2,
      t0_seq: 455,
      vad_end_ms: 590,
      stt_final_ms: 99.5,
      llm_first_token_ms: 414.5,
      first_sentence_ms: 0.5,
      tool_ms: 262,
      first_sentence_start_ms: null,
      tool_start_ms: null,
      ack_audio_ms: 1104.5,
      tts_first_audio_ms: 104.5,
      total_ms: 1473.5,
      detect_to_stop_ms: null,
      llm_provider: "fake:tool-model",
      outcome: "ok",
      interrupted: false,
    });
    expect(INTERRUPTED_TURN).toEqual({
      ...base,
      turn_id: 3,
      t0_seq: 803,
      vad_end_ms: 576,
      stt_final_ms: 80,
      llm_first_token_ms: 150,
      first_sentence_ms: 20,
      tool_ms: null,
      first_sentence_start_ms: null,
      tool_start_ms: null,
      ack_audio_ms: null,
      tts_first_audio_ms: 90,
      total_ms: 916,
      detect_to_stop_ms: 8.5,
      llm_provider: "fake:plain-model",
      outcome: "interrupted",
      interrupted: true,
    });
    expect(NULL_STAGES_TURN).toEqual({
      ...base,
      turn_id: 4,
      t0_seq: 1120,
      vad_end_ms: 576,
      stt_final_ms: 84,
      llm_first_token_ms: null,
      first_sentence_ms: null,
      tool_ms: null,
      first_sentence_start_ms: null,
      tool_start_ms: null,
      ack_audio_ms: null,
      tts_first_audio_ms: null,
      total_ms: null,
      detect_to_stop_ms: null,
      llm_provider: null,
      outcome: "failed",
      interrupted: false,
    });
    expect(ALL_NULL_TURN).toEqual({
      ...base,
      turn_id: 5,
      t0_seq: null,
      vad_end_ms: null,
      stt_final_ms: null,
      llm_first_token_ms: null,
      first_sentence_ms: null,
      tool_ms: null,
      first_sentence_start_ms: null,
      tool_start_ms: null,
      ack_audio_ms: null,
      tts_first_audio_ms: null,
      total_ms: null,
      detect_to_stop_ms: null,
      llm_provider: null,
      outcome: "aborted",
      interrupted: false,
    });
    for (const event of [PLAIN_TURN, TOOL_TURN, INTERRUPTED_TURN, NULL_STAGES_TURN, ALL_NULL_TURN]) {
      expect(() => TurnMetricsEventSchema.parse(event)).not.toThrow();
    }
  });
});

describe("buildTurnWaterfall (fixed events)", () => {
  it("maps a plain turn to its bars, and the value 0 of first_sentence_ms gives a bar", () => {
    const result = buildTurnWaterfall(PLAIN_TURN);
    expect(result.bars).toEqual([
      bar("vad_end", 590, 0, 590),
      bar("stt_final", 106.5, 590, 696.5),
      bar("llm_first_token", 392.5, 696.5, 1089),
      bar("first_sentence", 0, null, null),
      bar("tts_first_audio", 102, 1089, 1191),
      bar("total", 1191, 0, 1191),
    ]);
    expect(result.scaleMs).toBe(1191);
    expect(result.turnId).toBe(1);
    expect(result.outcome).toBe("ok");
    expect(result.interrupted).toBe(false);
    expect(result.llmProvider).toBe("fake:plain-model");
  });

  it("maps a tool turn to its bars, and the tool bar has no start", () => {
    const result = buildTurnWaterfall(TOOL_TURN);
    expect(result.bars).toEqual([
      bar("vad_end", 590, 0, 590),
      bar("stt_final", 99.5, 590, 689.5),
      bar("llm_first_token", 414.5, 689.5, 1104),
      bar("ack_audio", 1104.5, 0, 1104.5),
      bar("tool", 262, null, null),
      bar("first_sentence", 0.5, null, null),
      bar("tts_first_audio", 104.5, 1369, 1473.5),
      bar("total", 1473.5, 0, 1473.5),
    ]);
    expect(result.scaleMs).toBe(1473.5);
    expect(result.turnId).toBe(2);
    expect(result.llmProvider).toBe("fake:tool-model");
  });

  it("maps an interrupted turn to its bars, with a barge-in stop bar that has no start", () => {
    const result = buildTurnWaterfall(INTERRUPTED_TURN);
    expect(result.bars).toEqual([
      bar("vad_end", 576, 0, 576),
      bar("stt_final", 80, 576, 656),
      bar("llm_first_token", 150, 656, 806),
      bar("first_sentence", 20, null, null),
      bar("tts_first_audio", 90, 826, 916),
      bar("total", 916, 0, 916),
      bar("detect_to_stop", 8.5, null, null),
    ]);
    expect(result.scaleMs).toBe(916);
    expect(result.turnId).toBe(3);
    expect(result.outcome).toBe("interrupted");
    expect(result.interrupted).toBe(true);
  });

  it("gives no bar for null stages, and does not show them as 0", () => {
    const result = buildTurnWaterfall(NULL_STAGES_TURN);
    expect(result.bars).toEqual([bar("vad_end", 576, 0, 576), bar("stt_final", 84, 576, 660)]);
    expect(stagesOf(NULL_STAGES_TURN)).toEqual(["vad_end", "stt_final"]);
    expect(result.scaleMs).toBe(660);
    expect(result.turnId).toBe(4);
    expect(result.outcome).toBe("failed");
    expect(result.llmProvider).toBeNull();
  });

  it("gives no bars and the scale 0 when all stages are null", () => {
    const result = buildTurnWaterfall(ALL_NULL_TURN);
    expect(result.bars).toEqual([]);
    expect(result.scaleMs).toBe(0);
    expect(result.turnId).toBe(5);
    expect(result.outcome).toBe("aborted");
    expect(result.interrupted).toBe(false);
    expect(result.llmProvider).toBeNull();
  });
});

describe("buildTurnWaterfall (other cases with null stages)", () => {
  it("gives no start to stt_final and llm_first_token when vad_end_ms is null", () => {
    const result = buildTurnWaterfall({ ...ALL_NULL_TURN, stt_final_ms: 84, llm_first_token_ms: 150 });
    expect(result.bars).toEqual([bar("stt_final", 84, null, null), bar("llm_first_token", 150, null, null)]);
    expect(result.scaleMs).toBe(150);
  });

  it("gives no start to llm_first_token when stt_final_ms is null", () => {
    const result = buildTurnWaterfall({ ...ALL_NULL_TURN, vad_end_ms: 576, llm_first_token_ms: 150 });
    expect(result.bars).toEqual([bar("vad_end", 576, 0, 576), bar("llm_first_token", 150, null, null)]);
    expect(result.scaleMs).toBe(576);
  });

  it("gives no start to tts_first_audio when total_ms is null", () => {
    const result = buildTurnWaterfall({ ...ALL_NULL_TURN, tts_first_audio_ms: 90 });
    expect(result.bars).toEqual([bar("tts_first_audio", 90, null, null)]);
    expect(result.scaleMs).toBe(90);
  });

  it("gives no start to tts_first_audio when total_ms - tts_first_audio_ms is less than 0", () => {
    const result = buildTurnWaterfall({ ...ALL_NULL_TURN, tts_first_audio_ms: 90, total_ms: 50 });
    expect(result.bars).toEqual([bar("tts_first_audio", 90, null, null), bar("total", 50, 0, 50)]);
    expect(result.scaleMs).toBe(90);
  });

  it("uses the value of a bar with no start for the scale (vad_end_ms 500, tool_ms 2000)", () => {
    const result = buildTurnWaterfall({ ...ALL_NULL_TURN, vad_end_ms: 500, tool_ms: 2000 });
    expect(result.bars).toEqual([bar("vad_end", 500, 0, 500), bar("tool", 2000, null, null)]);
    expect(result.scaleMs).toBe(2000);
  });
});

describe("buildTurnWaterfall (purity)", () => {
  it("does not change a frozen tool turn event and gives an equal result two times", () => {
    const frozen: TurnMetricsEvent = Object.freeze({ ...TOOL_TURN });
    const first = buildTurnWaterfall(frozen);
    const second = buildTurnWaterfall(frozen);
    expect(second).toEqual(first);
    expect(frozen).toEqual(TOOL_TURN);
  });

  it("does not change a frozen interrupted turn event", () => {
    const frozen: TurnMetricsEvent = Object.freeze({ ...INTERRUPTED_TURN });
    expect(buildTurnWaterfall(frozen)).toEqual(buildTurnWaterfall(INTERRUPTED_TURN));
    expect(frozen).toEqual(INTERRUPTED_TURN);
  });
});

describe("toPercent and formatMs", () => {
  it("gives a percentage of the scale with 2 decimals, limited to 0 to 100", () => {
    expect(toPercent(590, 1191)).toBe(49.54);
    expect(toPercent(106.5, 1191)).toBe(8.94);
    expect(toPercent(1089, 1191)).toBe(91.44);
    expect(toPercent(5, 0)).toBe(0);
    expect(toPercent(200, 100)).toBe(100);
    expect(toPercent(-5, 100)).toBe(0);
  });

  it("writes a time in milliseconds with 1 decimal", () => {
    expect(formatMs(0)).toBe("0.0 ms");
    expect(formatMs(590)).toBe("590.0 ms");
    expect(formatMs(1104.5)).toBe("1104.5 ms");
  });
});

describe("buildTurnWaterfall (start offsets of the tool bar and the first_sentence bar)", () => {
  it("starts the first_sentence bar at first_sentence_start_ms in a plain turn", () => {
    const result = buildTurnWaterfall(PLAIN_TURN_WITH_OFFSETS);
    expect(result.bars).toEqual([
      bar("vad_end", 590, 0, 590),
      bar("stt_final", 106.5, 590, 696.5),
      bar("llm_first_token", 392.5, 696.5, 1089),
      bar("first_sentence", 0, 1089, 1089),
      bar("tts_first_audio", 102, 1089, 1191),
      bar("total", 1191, 0, 1191),
    ]);
    expect(result.scaleMs).toBe(1191);
    expect(result.turnId).toBe(6);
    expect(toPercent(1089, result.scaleMs)).toBe(91.44);
    expect(toPercent(0, result.scaleMs)).toBe(0);
  });

  it("starts the tool bar at tool_start_ms and the first_sentence bar at first_sentence_start_ms in a tool turn", () => {
    const result = buildTurnWaterfall(TOOL_TURN_WITH_OFFSETS);
    expect(result.bars).toEqual([
      bar("vad_end", 590, 0, 590),
      bar("stt_final", 99.5, 590, 689.5),
      bar("llm_first_token", 414.5, 689.5, 1104),
      bar("ack_audio", 1104.5, 0, 1104.5),
      bar("tool", 262, 1106.5, 1368.5),
      bar("first_sentence", 0.5, 1368.5, 1369),
      bar("tts_first_audio", 104.5, 1369, 1473.5),
      bar("total", 1473.5, 0, 1473.5),
    ]);
    expect(result.scaleMs).toBe(1473.5);
    expect(result.turnId).toBe(7);
    expect(toPercent(1106.5, result.scaleMs)).toBe(75.09);
    expect(toPercent(262, result.scaleMs)).toBe(17.78);
    expect(toPercent(1368.5, result.scaleMs)).toBe(92.87);
    expect(toPercent(0.5, result.scaleMs)).toBe(0.03);
    expect(toPercent(1369, result.scaleMs)).toBe(92.91);
    expect(toPercent(104.5, result.scaleMs)).toBe(7.09);
  });

  it("starts the first_sentence bar in an interrupted turn, and the barge-in stop bar keeps no start", () => {
    const result = buildTurnWaterfall(INTERRUPTED_TURN_WITH_OFFSETS);
    expect(result.bars).toEqual([
      bar("vad_end", 576, 0, 576),
      bar("stt_final", 80, 576, 656),
      bar("llm_first_token", 150, 656, 806),
      bar("first_sentence", 20, 806, 826),
      bar("tts_first_audio", 90, 826, 916),
      bar("total", 916, 0, 916),
      bar("detect_to_stop", 8.5, null, null),
    ]);
    expect(result.scaleMs).toBe(916);
    expect(result.turnId).toBe(8);
    expect(toPercent(806, result.scaleMs)).toBe(87.99);
    expect(toPercent(20, result.scaleMs)).toBe(2.18);
  });

  it("gives a start only to the bar whose field has a value (tool_start_ms set, first_sentence_start_ms null)", () => {
    const result = buildTurnWaterfall({ ...TOOL_TURN, tool_start_ms: 1106.5 });
    expect(result.bars.find((b) => b.stage === "tool")).toEqual(bar("tool", 262, 1106.5, 1368.5));
    expect(result.bars.find((b) => b.stage === "first_sentence")).toEqual(bar("first_sentence", 0.5, null, null));
    expect(result.scaleMs).toBe(1473.5);
  });

  it("gives no bar for a start field when the value of its stage is null", () => {
    const result = buildTurnWaterfall({
      ...ALL_NULL_TURN,
      vad_end_ms: 576,
      tool_start_ms: 776,
      first_sentence_start_ms: 900,
    });
    expect(result.bars).toEqual([bar("vad_end", 576, 0, 576)]);
    expect(result.scaleMs).toBe(576);
  });

  it("uses the end of a placed tool bar for the scale (vad_end_ms 500, tool_ms 2000, tool_start_ms 700)", () => {
    const result = buildTurnWaterfall({ ...ALL_NULL_TURN, vad_end_ms: 500, tool_ms: 2000, tool_start_ms: 700 });
    expect(result.bars).toEqual([bar("vad_end", 500, 0, 500), bar("tool", 2000, 700, 2700)]);
    expect(result.scaleMs).toBe(2700);
    expect(toPercent(700, result.scaleMs)).toBe(25.93);
    expect(toPercent(2000, result.scaleMs)).toBe(74.07);
  });

  it("reads first_sentence_start_ms 0 as a start, not as a null", () => {
    const result = buildTurnWaterfall({ ...ALL_NULL_TURN, first_sentence_ms: 20, first_sentence_start_ms: 0 });
    expect(result.bars).toEqual([bar("first_sentence", 20, 0, 20)]);
    expect(result.scaleMs).toBe(20);
  });

  it("keeps the bars of the base for a tool turn with both start fields null", () => {
    const result = buildTurnWaterfall(TOOL_TURN);
    expect(TOOL_TURN.tool_start_ms).toBeNull();
    expect(TOOL_TURN.first_sentence_start_ms).toBeNull();
    expect(result.bars).toEqual([
      bar("vad_end", 590, 0, 590),
      bar("stt_final", 99.5, 590, 689.5),
      bar("llm_first_token", 414.5, 689.5, 1104),
      bar("ack_audio", 1104.5, 0, 1104.5),
      bar("tool", 262, null, null),
      bar("first_sentence", 0.5, null, null),
      bar("tts_first_audio", 104.5, 1369, 1473.5),
      bar("total", 1473.5, 0, 1473.5),
    ]);
    const tool = result.bars.find((b) => b.stage === "tool");
    const firstSentence = result.bars.find((b) => b.stage === "first_sentence");
    expect(tool?.startMs).toBeNull();
    expect(tool?.endMs).toBeNull();
    expect(firstSentence?.startMs).toBeNull();
    expect(firstSentence?.endMs).toBeNull();
    expect(result.scaleMs).toBe(1473.5);
  });
});
