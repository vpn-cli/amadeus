import type { GetSessionResponse, TranscriptItem, TranscriptToolCall, TurnMetricsEvent } from "@amadeus/protocol";
import {
  ALL_NULL_TURN,
  INTERRUPTED_TURN,
  NULL_STAGES_TURN,
  PLAIN_TURN,
  TOOL_TURN,
} from "../waterfall/fixtures.js";
import type { CallRecordManifest } from "./call-record.js";
import type { StoredTurnMetrics } from "./call-turns.js";

/**
 * Fixed data for the tests of the call inspector: one saved session with 6 turn IDs,
 * one empty session and the JSON files of audio records. They need no server and no API key.
 */

export const INSPECTOR_SESSION_ID = "11111111-1111-4111-8111-111111111111";

/** The start of the session: 2026-01-01T00:00:00.000Z. */
export const INSPECTOR_STARTED_AT = 1767225600000;

const T = INSPECTOR_STARTED_AT;

/** A stored metrics row: the turn_metrics event without the keys type and interrupted. */
function storedRow(event: TurnMetricsEvent): StoredTurnMetrics {
  const row: Partial<TurnMetricsEvent> = { ...event };
  delete row.type;
  delete row.interrupted;
  return row as StoredTurnMetrics;
}

function item(
  turnId: number,
  role: TranscriptItem["role"],
  text: string,
  createdOffsetMs: number,
  extra: Partial<TranscriptItem> = {},
): TranscriptItem {
  return {
    turn_id: turnId,
    role,
    kind: "reply",
    text,
    spoken_text: null,
    played_ms: null,
    interrupted: false,
    heard_estimated: false,
    tool_calls: [],
    created_at: T + createdOffsetMs,
    ...extra,
  };
}

const TC1: TranscriptToolCall = {
  name: "get_order_status",
  args: { order_id: "1042" },
  result: { order_id: "1042", status: "shipped", eta: "Friday" },
  ok: true,
  duration_ms: 12.5,
};

const TC2: TranscriptToolCall = {
  name: "search_help",
  args: { query: "delivery times" },
  result: { error: "timeout" },
  ok: false,
  duration_ms: 3000,
};

const TURN_1_AGENT = "Yes. The shop is open until 6 pm.";
const TURN_2_AGENT = "Order 1042 is on its way. It arrives on Friday.";

/**
 * A saved session with 6 turn IDs:
 * 1 plain, 2 with 2 tool calls, 3 interrupted, 4 failed with an agent clip and an error,
 * 5 only a metrics row with no stage time, 6 only an error. One error has no turn.
 */
export const INSPECTOR_SESSION: GetSessionResponse = {
  session: {
    id: INSPECTOR_SESSION_ID,
    started_at: T,
    ended_at: T + 65432,
    end_reason: "user_end_call",
    timezone: "Europe/Berlin",
    config: {},
  },
  transcript: [
    item(1, "user", "Is the shop open today?", 5000),
    item(1, "agent", TURN_1_AGENT, 6200, { spoken_text: TURN_1_AGENT, played_ms: 2600 }),
    item(2, "user", "Where is order 1042?", 12000),
    item(2, "agent", TURN_2_AGENT, 13500, { spoken_text: TURN_2_AGENT, played_ms: 4500, tool_calls: [TC1, TC2] }),
    item(3, "user", "What is the return policy?", 20000),
    item(
      3,
      "agent",
      "You can return an item in 30 days. The item must be unused. We pay the return shipping.",
      21000,
      { spoken_text: "You can return an item in 30 days.", played_ms: 1840, interrupted: true, heard_estimated: true },
    ),
    item(4, "user", "Send me the invoice.", 40000),
    item(4, "agent", "Sorry, I had a problem. Please say that again.", 41500, { kind: "clip" }),
  ],
  metrics: [PLAIN_TURN, TOOL_TURN, INTERRUPTED_TURN, NULL_STAGES_TURN, ALL_NULL_TURN].map(storedRow),
  errors: [
    {
      turn_id: 4,
      stage: "llm",
      code: "llm_timeout",
      message: "The LLM gave no token in 4000 ms.",
      recoverable: true,
      at: T + 41000,
    },
    {
      turn_id: null,
      stage: "ws",
      code: "slow_client",
      message: "The client read the audio too slowly.",
      recoverable: true,
      at: T + 50000,
    },
    {
      turn_id: 6,
      stage: "stt",
      code: "stt_closed",
      message: "The STT session closed.",
      recoverable: false,
      at: T + 60000,
    },
  ],
};

/** A saved session with no turn: the call did not end and has no transcript. */
export const INSPECTOR_EMPTY_SESSION: GetSessionResponse = {
  session: {
    id: "22222222-2222-4222-8222-222222222222",
    started_at: T,
    ended_at: null,
    end_reason: null,
    timezone: "Europe/Berlin",
    config: {},
  },
  transcript: [],
  metrics: [],
  errors: [],
};

/** The JSON file of the audio record of INSPECTOR_SESSION. */
export const INSPECTOR_RECORD: CallRecordManifest = {
  version: 1,
  session_id: INSPECTOR_SESSION_ID,
  status: "complete",
  stop_reason: null,
  end_reason: "user_end_call",
  mic: {
    file: `${INSPECTOR_SESSION_ID}.mic.wav`,
    sample_rate: 16000,
    channels: 1,
    bytes: 2080000,
    duration_ms: 65000,
  },
  agent: {
    file: `${INSPECTOR_SESSION_ID}.agent.wav`,
    sample_rate: 24000,
    channels: 1,
    bytes: 739200,
    duration_ms: 15400,
  },
  turns: [
    { turn_id: 1, mic: { start_ms: 3000, end_ms: 5000 }, agent: { start_ms: 0, end_ms: 2600 }, played_ms: 2600, interrupted: false },
    { turn_id: 2, mic: { start_ms: 10000, end_ms: 11900 }, agent: { start_ms: 2600, end_ms: 7100 }, played_ms: 4500, interrupted: false },
    { turn_id: 3, mic: { start_ms: 18000, end_ms: 19800 }, agent: { start_ms: 7100, end_ms: 12300 }, played_ms: 1840, interrupted: true },
    { turn_id: 4, mic: { start_ms: 38000, end_ms: 39200 }, agent: { start_ms: 12300, end_ms: 15400 }, played_ms: 3100, interrupted: false },
    { turn_id: 5, mic: { start_ms: 61240, end_ms: 65000 }, agent: null, played_ms: null, interrupted: false },
  ],
};

/**
 * The same record with agent_at_mic_ms for each turn (the one time line of the 2 files).
 * Turn 5 has no agent audio, so its value is null.
 */
const TIMELINE_AT_MIC_MS: readonly (number | null)[] = [5600, 12500, 20400, 39800, null];

export const INSPECTOR_RECORD_TIMELINE: CallRecordManifest = {
  ...INSPECTOR_RECORD,
  turns: INSPECTOR_RECORD.turns.map((turn, index) => ({ ...turn, agent_at_mic_ms: TIMELINE_AT_MIC_MS[index] ?? null })),
};

/** The same record, but the recorder stopped because its queue was full. */
export const INSPECTOR_RECORD_TRUNCATED: CallRecordManifest = {
  ...INSPECTOR_RECORD,
  status: "truncated",
  stop_reason: "queue_overflow",
};

/** A copy of a real JSON file of a call with the fake adapters (4 turns). */
export const REAL_RECORD_SAMPLE: unknown = {
  version: 1,
  session_id: "0aba0d4c-4190-43e2-8b50-26c027300e6e",
  status: "complete",
  stop_reason: null,
  end_reason: "user_end_call",
  mic: {
    file: "0aba0d4c-4190-43e2-8b50-26c027300e6e.mic.wav",
    sample_rate: 16000,
    channels: 1,
    bytes: 664320,
    duration_ms: 20760,
  },
  agent: {
    file: "0aba0d4c-4190-43e2-8b50-26c027300e6e.agent.wav",
    sample_rate: 24000,
    channels: 1,
    bytes: 30720,
    duration_ms: 640,
  },
  turns: [
    { turn_id: 1, mic: { start_ms: 4560, end_ms: 6980 }, agent: { start_ms: 0, end_ms: 160 }, played_ms: 160, interrupted: false },
    { turn_id: 2, mic: { start_ms: 10100, end_ms: 11400 }, agent: { start_ms: 160, end_ms: 320 }, played_ms: 160, interrupted: false },
    { turn_id: 3, mic: { start_ms: 14480, end_ms: 15780 }, agent: { start_ms: 320, end_ms: 480 }, played_ms: 160, interrupted: false },
    { turn_id: 4, mic: { start_ms: 19040, end_ms: 19840 }, agent: { start_ms: 480, end_ms: 640 }, played_ms: 160, interrupted: false },
  ],
};
