// Fixed bodies of GET /sessions/:id/cost for the CallCost tests and the inspector tests.
// No app module imports this file.
import type { CallCostBody } from "./call-cost.js";

/** The same value as INSPECTOR_SESSION_ID of the inspector fixtures. */
export const COST_SESSION_ID = "11111111-1111-4111-8111-111111111111";

const NO_USAGE = {
  stt_audio_ms: 0,
  llm_prompt_tokens: 0,
  llm_completion_tokens: 0,
  llm_requests: 0,
  llm_requests_without_usage: 0,
  tts_chars: 0,
} as const;

/** A call with a known price for each line. */
export const COST_KNOWN: CallCostBody = {
  session_id: COST_SESSION_ID,
  currency: "USD",
  total_usd: 0.002229,
  usd_per_minute: 0.02325913043478261,
  call_duration_ms: 5750,
  lines: [
    {
      ...NO_USAGE,
      stage: "stt",
      adapter: "fake-stt",
      model: "",
      cost_usd: 0.00024,
      unknown_reason: null,
      stt_audio_ms: 2400,
    },
    {
      ...NO_USAGE,
      stage: "llm",
      adapter: "fake-llm",
      model: "fake-qwen",
      cost_usd: 0.000129,
      unknown_reason: null,
      llm_prompt_tokens: 65,
      llm_completion_tokens: 32,
      llm_requests: 3,
    },
    {
      ...NO_USAGE,
      stage: "tts",
      adapter: "fake-tts",
      model: "",
      cost_usd: 0.00186,
      unknown_reason: null,
      tts_chars: 62,
    },
  ],
};

/** The same call with no price entry for each adapter (a keyless call). */
export const COST_UNKNOWN: CallCostBody = {
  ...COST_KNOWN,
  total_usd: null,
  usd_per_minute: null,
  call_duration_ms: 5750,
  lines: COST_KNOWN.lines.map((line) => ({ ...line, cost_usd: null, unknown_reason: "no_price_entry" })),
};

/** A call with no usage row. */
export const COST_EMPTY: CallCostBody = {
  session_id: COST_SESSION_ID,
  currency: "USD",
  total_usd: 0,
  usd_per_minute: 0,
  call_duration_ms: 5000,
  lines: [],
};
