// Fixed data for the CallSummary tests and for the images of the e2e script.
// No app module imports this file.
import type { GetSessionResponse } from "@amadeus/protocol";
import type { SessionSummary } from "./CallSummary.js";

export const SUMMARY_SESSION_ID = "11111111-1111-4111-8111-111111111111";

export const OK_SUMMARY: SessionSummary = {
  status: "ok",
  intent: "Check the status of two orders.",
  orders: [
    { order_id: "A1042", status: "shipped" },
    { order_id: "B2077", status: null },
  ],
  result: "The agent gave the status of order A1042.",
  follow_up: "Send the tracking link for order B2077.",
  model: "fake:summary-model",
  prompt_version: "summary-v1",
  reason: null,
  created_at: 6000,
};

export const OK_SUMMARY_PLAIN: SessionSummary = {
  ...OK_SUMMARY,
  intent: "Ask for the opening hours.",
  orders: [],
  result: "The agent gave the opening hours.",
  follow_up: null,
};

export const FAILED_SUMMARY: SessionSummary = {
  status: "failed",
  intent: null,
  orders: null,
  result: null,
  follow_up: null,
  model: "fake:summary-model",
  prompt_version: "summary-v1",
  reason: "timeout",
  created_at: 6000,
};

export const SKIPPED_SUMMARY: SessionSummary = {
  ...FAILED_SUMMARY,
  status: "skipped",
  reason: "no_user_turn",
};

/** Summary text that looks like HTML. The view must show it as text only. */
export const UNSAFE_SUMMARY: SessionSummary = {
  ...OK_SUMMARY,
  intent: '<img src="x" onerror="alert(1)">',
  orders: [{ order_id: "<b>A1</b>", status: "<script>alert(2)</script>" }],
  result: '<a href="#x">link</a>',
  follow_up: "&lt;i&gt;x&lt;/i&gt;",
};

/**
 * A body of GET /sessions/:id that passes GetSessionResponseSchema.
 * With no argument (or undefined), the body has no own key summary. Else summary is the argument (also null).
 */
export function sessionBody(summary?: SessionSummary | null): GetSessionResponse {
  const body: GetSessionResponse = {
    session: {
      id: SUMMARY_SESSION_ID,
      started_at: 1000,
      ended_at: 5000,
      end_reason: "user_end_call",
      timezone: "UTC",
      config: {},
    },
    transcript: [
      {
        turn_id: 1,
        role: "user",
        kind: "reply",
        text: "Where is order A1042?",
        spoken_text: null,
        played_ms: null,
        interrupted: false,
        heard_estimated: false,
        tool_calls: [],
        created_at: 1500,
      },
      {
        turn_id: 1,
        role: "agent",
        kind: "reply",
        text: "Order A1042 is shipped.",
        spoken_text: "Order A1042 is shipped.",
        played_ms: 1200,
        interrupted: false,
        heard_estimated: false,
        tool_calls: [],
        created_at: 2500,
      },
    ],
    metrics: [
      {
        turn_id: 1,
        t0_seq: 12,
        vad_end_ms: 576,
        stt_final_ms: 80,
        llm_first_token_ms: 20,
        first_sentence_ms: 5,
        tool_ms: null,
        first_sentence_start_ms: null,
        tool_start_ms: null,
        ack_audio_ms: null,
        tts_first_audio_ms: 20,
        total_ms: 210.5,
        total_client_ms: null,
        client_latency_source: null,
        detect_to_stop_ms: null,
        llm_provider: "fake-qwen",
        outcome: "ok",
      },
    ],
    errors: [],
  };
  if (summary === undefined) {
    return body;
  }
  return { ...body, summary };
}
