import { z } from "zod";

export const SessionModeSchema = z.enum(["echo", "agent"]);

export const CreateSessionBodySchema = z
  .object({
    mode: SessionModeSchema.optional(),
  })
  .strict();

export const ProtocolVersionSchema = z.literal(1);

export const SessionStateSchema = z.enum([
  "IDLE",
  "LISTENING",
  "THINKING",
  "SPEAKING",
  "ENDED",
]);

export const PipelineStageSchema = z.enum([
  "protocol",
  "vad",
  "stt",
  "llm",
  "tool",
  "tts",
  "ws",
  "session",
]);

export const EndReasonSchema = z.enum([
  "user_end_call",
  "silence_timeout",
  "max_duration",
  "ws_drop",
  "protocol_error",
  "internal_error",
]);

// --- Client -> Server ---
export const SessionStartEventSchema = z.object({
  type: z.literal("session_start"),
  timezone: z
    .string()
    .min(1)
    .refine((tz) => {
      try {
        Intl.DateTimeFormat(undefined, { timeZone: tz });
        return true;
      } catch {
        return false;
      }
    }, "Invalid IANA timezone"),
  protocol_version: z.number().int().positive(),
});

export const InterruptEventSchema = z.object({
  type: z.literal("interrupt"),
  turn_id: z.number().int().positive(),
  played_ms: z.number().nonnegative(),
  detect_to_stop_ms: z.number().nonnegative(),
});

export const ClientLatencySourceSchema = z.enum([
  "outputLatency",
  "baseLatency",
  "none",
]);

export const PlaybackDoneEventSchema = z.object({
  type: z.literal("playback_done"),
  turn_id: z.number().int().positive(),
  played_ms: z.number().nonnegative(),
});

export const ClientTurnMetricsEventSchema = z.object({
  type: z.literal("client_turn_metrics"),
  turn_id: z.number().int().positive(),
  total_client_ms: z.number().nonnegative(),
  client_latency_source: ClientLatencySourceSchema,
});

export const EndCallEventSchema = z.object({
  type: z.literal("end_call"),
});

export const ResumeEventSchema = z.object({
  type: z.literal("resume"),
  turn_id: z.number().int().positive(),
  played_ms: z.number().nonnegative(),
  paused_ms: z.number().nonnegative(),
});

export const ClientJsonEventSchema = z.discriminatedUnion("type", [
  SessionStartEventSchema,
  InterruptEventSchema,
  ResumeEventSchema,
  PlaybackDoneEventSchema,
  ClientTurnMetricsEventSchema,
  EndCallEventSchema,
]);

// --- Server -> Client ---
export const SessionReadyEventSchema = z.object({
  type: z.literal("session_ready"),
  session_id: z.string().min(1),
  protocol_version: ProtocolVersionSchema,
  timezone: z.string().min(1),
});

export const StateEventSchema = z.object({
  type: z.literal("state"),
  state: SessionStateSchema,
});

export const TranscriptPartialEventSchema = z.object({
  type: z.literal("transcript_partial"),
  text: z.string(),
  turn_id: z.number().int().positive(),
});

export const TranscriptFinalEventSchema = z.object({
  type: z.literal("transcript_final"),
  text: z.string(),
  turn_id: z.number().int().positive(),
});

export const AgentTextEventSchema = z.object({
  type: z.literal("agent_text"),
  text: z.string(),
  turn_id: z.number().int().positive(),
  sentence_idx: z.number().int().nonnegative(),
});

export const ToolStatusEventSchema = z.object({
  type: z.literal("tool_status"),
  turn_id: z.number().int().positive(),
  name: z.string().min(1),
  phase: z.enum(["started", "succeeded", "failed"]),
});

export const AudioStartKindSchema = z.enum(["ack", "reply", "clip"]);

export const AudioStartEventSchema = z.object({
  type: z.literal("audio_start"),
  turn_id: z.number().int().positive(),
  kind: AudioStartKindSchema,
  seq: z.number().int().nonnegative(),
});

export const AgentAudioEndEventSchema = z.object({
  type: z.literal("agent_audio_end"),
  turn_id: z.number().int().positive(),
  total_bytes: z.number().int().nonnegative(),
});

export const TurnOutcomeSchema = z.enum([
  "ok",
  "interrupted",
  "fallback",
  "failed",
  "aborted",
]);

export const TurnMetricsEventSchema = z.object({
  type: z.literal("turn_metrics"),
  turn_id: z.number().int().positive(),
  t0_seq: z.number().int().nonnegative().nullable(),
  vad_end_ms: z.number().nonnegative().nullable(),
  stt_final_ms: z.number().nonnegative().nullable(),
  llm_first_token_ms: z.number().nonnegative().nullable(),
  first_sentence_ms: z.number().nonnegative().nullable(),
  tool_ms: z.number().nonnegative().nullable(),
  first_sentence_start_ms: z.number().nonnegative().nullable().default(null),
  tool_start_ms: z.number().nonnegative().nullable().default(null),
  ack_audio_ms: z.number().nonnegative().nullable(),
  tts_first_audio_ms: z.number().nonnegative().nullable(),
  total_ms: z.number().nonnegative().nullable(),
  total_client_ms: z.number().nonnegative().nullable(),
  client_latency_source: ClientLatencySourceSchema.nullable(),
  detect_to_stop_ms: z.number().nonnegative().nullable(),
  llm_provider: z.string().min(1).nullable(),
  outcome: TurnOutcomeSchema,
  interrupted: z.boolean(),
});

export const ErrorEventSchema = z.object({
  type: z.literal("error"),
  code: z.string().min(1),
  stage: PipelineStageSchema,
  message: z.string().min(1),
  recoverable: z.boolean(),
});

export const CallEndedEventSchema = z.object({
  type: z.literal("call_ended"),
  reason: EndReasonSchema,
});

export const ServerJsonEventSchema = z.discriminatedUnion("type", [
  SessionReadyEventSchema,
  StateEventSchema,
  TranscriptPartialEventSchema,
  TranscriptFinalEventSchema,
  AgentTextEventSchema,
  ToolStatusEventSchema,
  AudioStartEventSchema,
  AgentAudioEndEventSchema,
  TurnMetricsEventSchema,
  ErrorEventSchema,
  CallEndedEventSchema,
]);

// --- HTTP GET /sessions/:id Response ---
export const TranscriptToolCallSchema = z.object({
  name: z.string().min(1),
  args: z.unknown(),
  result: z.unknown(),
  ok: z.boolean(),
  duration_ms: z.number().nonnegative(),
});

export const TranscriptItemSchema = z.object({
  turn_id: z.number().int().positive(),
  role: z.enum(["user", "agent"]),
  kind: z.enum(["reply", "clip"]),
  text: z.string(),
  spoken_text: z.string().nullable(),
  played_ms: z.number().nonnegative().nullable(),
  interrupted: z.boolean(),
  heard_estimated: z.boolean(),
  tool_calls: z.array(TranscriptToolCallSchema),
  created_at: z.number().nonnegative(),
});

export const GetSessionResponseSchema = z.object({
  session: z.object({
    id: z.string().min(1),
    started_at: z.number().nonnegative(),
    ended_at: z.number().nonnegative().nullable(),
    end_reason: z.string().nullable(),
    timezone: z.string().min(1),
    config: z.record(z.string(), z.unknown()),
  }),
  transcript: z.array(TranscriptItemSchema),
  metrics: z.array(
    TurnMetricsEventSchema.omit({ type: true, interrupted: true }),
  ),
  errors: z.array(
    z.object({
      turn_id: z.number().int().positive().nullable(),
      stage: z.string(),
      code: z.string().min(1),
      message: z.string().min(1),
      recoverable: z.boolean(),
      at: z.number().nonnegative(),
    }),
  ),
  summary: z
    .object({
      status: z.enum(["ok", "failed", "skipped"]),
      intent: z.string().nullable(),
      orders: z
        .array(z.object({ order_id: z.string().min(1), status: z.string().nullable() }))
        .nullable(),
      result: z.string().nullable(),
      follow_up: z.string().nullable(),
      model: z.string().min(1),
      prompt_version: z.string().min(1),
      reason: z
        .enum(["no_user_turn", "invalid_reply", "llm_error", "timeout", "shutdown"])
        .nullable(),
      created_at: z.number().nonnegative(),
    })
    .nullable().optional(),
});

// --- Inferred Types ---
export type SessionMode = z.infer<typeof SessionModeSchema>;
export type CreateSessionBody = z.infer<typeof CreateSessionBodySchema>;
export type ProtocolVersion = z.infer<typeof ProtocolVersionSchema>;
export type SessionState = z.infer<typeof SessionStateSchema>;
export type PipelineStage = z.infer<typeof PipelineStageSchema>;
export type EndReason = z.infer<typeof EndReasonSchema>;

export type SessionStartEvent = z.infer<typeof SessionStartEventSchema>;
export type InterruptEvent = z.infer<typeof InterruptEventSchema>;
export type ResumeEvent = z.infer<typeof ResumeEventSchema>;
export type ClientLatencySource = z.infer<typeof ClientLatencySourceSchema>;
export type PlaybackDoneEvent = z.infer<typeof PlaybackDoneEventSchema>;
export type ClientTurnMetricsEvent = z.infer<
  typeof ClientTurnMetricsEventSchema
>;
export type EndCallEvent = z.infer<typeof EndCallEventSchema>;
export type ClientJsonEvent = z.infer<typeof ClientJsonEventSchema>;

export type SessionReadyEvent = z.infer<typeof SessionReadyEventSchema>;
export type StateEvent = z.infer<typeof StateEventSchema>;
export type TranscriptPartialEvent = z.infer<typeof TranscriptPartialEventSchema>;
export type TranscriptFinalEvent = z.infer<typeof TranscriptFinalEventSchema>;
export type AgentTextEvent = z.infer<typeof AgentTextEventSchema>;
export type ToolStatusEvent = z.infer<typeof ToolStatusEventSchema>;
export type AudioStartKind = z.infer<typeof AudioStartKindSchema>;
export type AudioStartEvent = z.infer<typeof AudioStartEventSchema>;
export type AgentAudioEndEvent = z.infer<typeof AgentAudioEndEventSchema>;
export type TurnOutcome = z.infer<typeof TurnOutcomeSchema>;
export type TurnMetricsEvent = z.infer<typeof TurnMetricsEventSchema>;
export type ErrorEvent = z.infer<typeof ErrorEventSchema>;
export type CallEndedEvent = z.infer<typeof CallEndedEventSchema>;
export type ServerJsonEvent = z.infer<typeof ServerJsonEventSchema>;
export type TranscriptToolCall = z.infer<typeof TranscriptToolCallSchema>;
export type TranscriptItem = z.infer<typeof TranscriptItemSchema>;
export type GetSessionResponse = z.infer<typeof GetSessionResponseSchema>;

// --- HTTP POST /sessions response ---
export const SessionTokenSchema = z.string().min(1).max(512);

export const CreateSessionResponseSchema = z.object({
  session_id: z.string().min(1),
  token: SessionTokenSchema.optional(),
  token_expires_at: z.number().int().nonnegative().optional(),
});

// --- Query of GET /ws/voice ---
export const VoiceWsQuerySchema = z.object({
  session_id: z.string().min(1),
  token: SessionTokenSchema.optional(),
});

export type CreateSessionResponse = z.infer<typeof CreateSessionResponseSchema>;
export type VoiceWsQuery = z.infer<typeof VoiceWsQuerySchema>;

const CallRecordRangeSchema = z
  .object({
    start_ms: z.number().nonnegative(),
    end_ms: z.number().nonnegative(),
  })
  .refine((range) => range.start_ms <= range.end_ms, {
    message: "start_ms must not be larger than end_ms",
  });

const CallRecordStreamInfoSchema = z.object({
  file: z.string(),
  sample_rate: z.number().nonnegative(),
  channels: z.number().nonnegative(),
  bytes: z.number().nonnegative(),
  duration_ms: z.number().nonnegative(),
});

const CallRecordTurnSchema = z.object({
  turn_id: z.number().int(),
  mic: CallRecordRangeSchema.nullable(),
  agent: CallRecordRangeSchema.nullable(),
  played_ms: z.number().nonnegative().nullable(),
  interrupted: z.boolean(),
  agent_at_mic_ms: z.number().nonnegative().nullable().optional(),
});

/** The JSON file of the audio record of one call (docs/call-record.md). */
export const CallRecordManifestSchema = z.object({
  version: z.literal(1),
  session_id: z.string(),
  status: z.enum(["complete", "truncated"]),
  stop_reason: z.enum(["queue_overflow", "write_error"]).nullable(),
  end_reason: z.string().nullable(),
  mic: CallRecordStreamInfoSchema,
  agent: CallRecordStreamInfoSchema,
  turns: z.array(CallRecordTurnSchema),
});

export type CallRecordManifest = z.infer<typeof CallRecordManifestSchema>;
