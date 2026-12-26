import type { TurnMetricsEvent } from "@amadeus/protocol";

/**
 * Fixed turn_metrics events for the waterfall tests. They need no server and no API key.
 */

/** A plain turn: no tool, no ack clip, no barge-in. first_sentence_ms 0 must give a bar. */
export const PLAIN_TURN: TurnMetricsEvent = {
  type: "turn_metrics",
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
  total_client_ms: null,
  client_latency_source: null,
  detect_to_stop_ms: null,
  llm_provider: "fake:plain-model",
  outcome: "ok",
  interrupted: false,
};

/** A turn with a tool call and an ack clip. */
export const TOOL_TURN: TurnMetricsEvent = {
  type: "turn_metrics",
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
  total_client_ms: null,
  client_latency_source: null,
  detect_to_stop_ms: null,
  llm_provider: "fake:tool-model",
  outcome: "ok",
  interrupted: false,
};

/** A turn that the caller interrupted (barge-in). */
export const INTERRUPTED_TURN: TurnMetricsEvent = {
  type: "turn_metrics",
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
  total_client_ms: null,
  client_latency_source: null,
  detect_to_stop_ms: 8.5,
  llm_provider: "fake:plain-model",
  outcome: "interrupted",
  interrupted: true,
};

/** A failed turn: only the first 2 stages have a value. */
export const NULL_STAGES_TURN: TurnMetricsEvent = {
  type: "turn_metrics",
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
  total_client_ms: null,
  client_latency_source: null,
  detect_to_stop_ms: null,
  llm_provider: null,
  outcome: "failed",
  interrupted: false,
};

/** An aborted turn: each stage is null. */
export const ALL_NULL_TURN: TurnMetricsEvent = {
  type: "turn_metrics",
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
  total_client_ms: null,
  client_latency_source: null,
  detect_to_stop_ms: null,
  llm_provider: null,
  outcome: "aborted",
  interrupted: false,
};

/** PLAIN_TURN with the start offset of the first sentence. It has no tool, so tool_start_ms is null. */
export const PLAIN_TURN_WITH_OFFSETS: TurnMetricsEvent = {
  ...PLAIN_TURN,
  turn_id: 6,
  first_sentence_start_ms: 1089,
  tool_start_ms: null,
};

/** TOOL_TURN with the start offsets of the tool bar and of the first sentence. */
export const TOOL_TURN_WITH_OFFSETS: TurnMetricsEvent = {
  ...TOOL_TURN,
  turn_id: 7,
  first_sentence_start_ms: 1368.5,
  tool_start_ms: 1106.5,
};

/** INTERRUPTED_TURN with the start offset of the first sentence. It has no tool, so tool_start_ms is null. */
export const INTERRUPTED_TURN_WITH_OFFSETS: TurnMetricsEvent = {
  ...INTERRUPTED_TURN,
  turn_id: 8,
  first_sentence_start_ms: 806,
  tool_start_ms: null,
};
