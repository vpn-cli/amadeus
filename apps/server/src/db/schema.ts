import {
  index,
  integer,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const sessions = sqliteTable("sessions", {
  id: text("id").primaryKey(),
  startedAt: integer("started_at").notNull(),
  endedAt: integer("ended_at"),
  endReason: text("end_reason"),
  timezone: text("timezone").notNull(),
  configJson: text("config_json").notNull(),
});

export const turns = sqliteTable(
  "turns",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    turnId: integer("turn_id").notNull(),
    role: text("role", { enum: ["user", "agent"] }).notNull(),
    kind: text("kind", { enum: ["reply", "clip"] }).notNull(),
    text: text("text").notNull(),
    spokenText: text("spoken_text"),
    playedMs: real("played_ms"),
    interrupted: integer("interrupted", { mode: "boolean" })
      .notNull()
      .default(false),
    heardEstimated: integer("heard_estimated", { mode: "boolean" })
      .notNull()
      .default(false),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("turns_session_turn_role_idx").on(
      table.sessionId,
      table.turnId,
      table.role,
    ),
  ],
);

export const toolCalls = sqliteTable(
  "tool_calls",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    turnId: integer("turn_id").notNull(),
    name: text("name").notNull(),
    argsJson: text("args_json").notNull(),
    resultJson: text("result_json"),
    ok: integer("ok", { mode: "boolean" }).notNull(),
    durationMs: real("duration_ms").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("tool_calls_session_turn_idx").on(table.sessionId, table.turnId),
  ],
);

export const turnMetrics = sqliteTable(
  "turn_metrics",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    turnId: integer("turn_id").notNull(),
    t0Seq: integer("t0_seq"),
    vadEndMs: real("vad_end_ms"),
    sttFinalMs: real("stt_final_ms"),
    llmFirstTokenMs: real("llm_first_token_ms"),
    firstSentenceMs: real("first_sentence_ms"),
    toolMs: real("tool_ms"),
    firstSentenceStartMs: real("first_sentence_start_ms"),
    toolStartMs: real("tool_start_ms"),
    ackAudioMs: real("ack_audio_ms"),
    ttsFirstAudioMs: real("tts_first_audio_ms"),
    totalMs: real("total_ms"),
    totalClientMs: real("total_client_ms"),
    clientLatencySource: text("client_latency_source"),
    detectToStopMs: real("detect_to_stop_ms"),
    llmProvider: text("llm_provider"),
    outcome: text("outcome").notNull(),
  },
  (table) => [
    uniqueIndex("turn_metrics_session_turn_idx").on(
      table.sessionId,
      table.turnId,
    ),
  ],
);

export const errors = sqliteTable(
  "errors",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    turnId: integer("turn_id"),
    stage: text("stage").notNull(),
    code: text("code").notNull(),
    message: text("message").notNull(),
    recoverable: integer("recoverable", { mode: "boolean" }).notNull(),
    at: integer("at").notNull(),
  },
  (table) => [index("errors_session_idx").on(table.sessionId)],
);

/**
 * Usage of each turn, stage, adapter and model. The repository adds the counters.
 * `model` is "" (not NULL) for stt and tts, because SQLite treats NULL values
 * as different in a unique index.
 */
export const turnUsage = sqliteTable(
  "turn_usage",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    turnId: integer("turn_id").notNull(),
    stage: text("stage", { enum: ["stt", "llm", "tts"] }).notNull(),
    adapter: text("adapter").notNull(),
    model: text("model").notNull(),
    sttAudioMs: integer("stt_audio_ms").notNull().default(0),
    llmPromptTokens: integer("llm_prompt_tokens").notNull().default(0),
    llmCompletionTokens: integer("llm_completion_tokens").notNull().default(0),
    llmRequests: integer("llm_requests").notNull().default(0),
    llmRequestsWithoutUsage: integer("llm_requests_without_usage")
      .notNull()
      .default(0),
    ttsChars: integer("tts_chars").notNull().default(0),
    /** "adapter" if the STT adapter reported the quantity, else "pipeline". */
    sttSource: text("stt_source", { enum: ["adapter", "pipeline"] })
      .notNull()
      .default("pipeline"),
    /** "adapter" if the TTS adapter reported the quantity, else "pipeline". */
    ttsSource: text("tts_source", { enum: ["adapter", "pipeline"] })
      .notNull()
      .default("pipeline"),
  },
  (table) => [
    uniqueIndex("turn_usage_key_idx").on(
      table.sessionId,
      table.turnId,
      table.stage,
      table.adapter,
      table.model,
    ),
  ],
);

export const dailyCallCounts = sqliteTable("daily_call_counts", {
  /** UTC day, "YYYY-MM-DD". */
  day: text("day").primaryKey(),
  count: integer("count").notNull(),
});

/**
 * The call summary of one session: one row after the outcome of the summary.
 * The status "ok" has the 4 fields (orders as JSON) and no reason. The status
 * "failed" or "skipped" has a reason and no fields.
 */
export const callSummaries = sqliteTable("call_summaries", {
  sessionId: text("session_id")
    .primaryKey()
    .references(() => sessions.id, { onDelete: "cascade" }),
  status: text("status", { enum: ["ok", "failed", "skipped"] }).notNull(),
  intent: text("intent"),
  ordersJson: text("orders_json"),
  result: text("result"),
  followUp: text("follow_up"),
  model: text("model").notNull(),
  promptVersion: text("prompt_version").notNull(),
  reason: text("reason"),
  createdAt: integer("created_at").notNull(),
});
