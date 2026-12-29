import type {
  AudioStartKind,
  EndReason,
  PipelineStage,
  SessionState,
  TurnOutcome,
} from "@amadeus/protocol";
import type { StageErrorCode } from "../adapters/types.js";

export type {
  AudioStartKind,
  EndReason,
  PipelineStage,
  SessionState,
  StageErrorCode,
  TurnOutcome,
};

export type TimeoutKey =
  | "stt_final"
  | "llm_first_token"
  | "llm_budget"
  | "tool"
  | "tts_first_audio"
  | "tts_stall"
  | "ack_end"
  | "goodbye_close"
  | "close_grace"
  | "continue_reply"
  | "silence"
  | "max_call";

export type ClipKind = "ack" | "fallback" | "goodbye";

/**
 * Why a fallback clip plays. "not_heard": the STT stage did not give a text.
 * "agent_error": the LLM, tool or TTS stage failed after the caller was heard.
 */
export type FallbackCause = "not_heard" | "agent_error";

export type AckSource = "clip" | "model";

export type TtsSegment = "ack" | "reply";

export type FallbackDeferredSource = "stage_error" | "stt_drop";

export type LlmProvider = "groq" | "gemini" | "cloudflare" | "local";

export type LlmReasoningFormat = "parsed" | "hidden";

export interface LlmModelEntry {
  readonly provider: LlmProvider;
  readonly model: string;
  readonly reasoningEffort: string;
  readonly reasoningFormat?: LlmReasoningFormat;
  /**
   * The temperature of each request of this entry, from 0 to 2. Not set: the
   * default of the adapter (0.2).
   */
  readonly temperature?: number;
  /**
   * The max_tokens of each request of this entry, a whole number from 16 to 4096.
   * Not set: the default of the adapter (512).
   */
  readonly maxTokens?: number;
  /**
   * The name of the variable of the API key of this entry, for example
   * GROQ_API_KEY_2. Never a key value. Only the adapter factory sets it, for a
   * groq entry when GROQ_API_KEY_FALLBACKS has names. LLM_MODELS cannot set it.
   */
  readonly keyAlias?: string;
}

export interface SessionConfig {
  readonly sttFinalMs: number;
  readonly llmFirstTokenMs: number;
  readonly llmBudgetMs: number;
  readonly toolMs: number;
  readonly ttsFirstAudioMs: number;
  readonly ttsStallMs: number;
  readonly ackEndGraceMs: number;
  readonly goodbyeCloseGraceMs: number;
  /**
   * G32: the wait in LISTENING after the goodbye of the agent before the call ends.
   * User speech opens a capture only at VAD_SPEECH_CONFIRM, onsetConfirmMs (256 ms)
   * after the onset, plus the network delay. Thus the default is 1500 ms, so that
   * speech that starts about 1 s after the goodbye still keeps the call open.
   */
  readonly closeGraceMs: number;
  readonly continueReplyMs: number;
  readonly silenceMs: number;
  readonly maxCallMs: number;
  readonly micStallMs: number;
  readonly llmModels: readonly LlmModelEntry[];
  readonly clips: {
    readonly ack: { readonly bytes: number };
    readonly fallback: { readonly bytes: number };
    readonly goodbye: { readonly bytes: number };
  };
  readonly msPerChar: number;
  readonly wsRttCapMs: number;
}

export interface SentenceRecord {
  readonly idx: number;
  readonly text: string;
}

/** The last agent audio that the caller could hear (for the text guard, pipeline/echo-text.ts). */
export interface AgentAudioText {
  readonly text: string;
  /** The end of the playback, or null while a clip plays. */
  readonly endedAt: number | null;
  /** The rest of a reply that an INTERRUPT stopped. A reply that is a continuation has no rest. */
  readonly unfinished?: UnfinishedReply;
}

/** An interrupted reply that a new turn continues ([PROPOSED G37]). */
export interface ContinuedReply {
  /** The turn of the user text that the reply answers. */
  readonly turnId: number;
  /** The text of the reply before the continuation. The caller heard all of it. */
  readonly heardText: string;
}

/** The part of an interrupted reply that the caller did not hear in full ([PROPOSED G37]). */
export interface UnfinishedReply extends ContinuedReply {
  /** From the first sentence that the caller did not hear in full. Never empty. */
  readonly sentences: readonly string[];
}

export interface ToolCallRef {
  readonly callId: string;
  readonly name: string;
}

export interface SessionContext {
  readonly state: SessionState;
  readonly sessionId: string;
  readonly timezone: string;
  readonly prewarming: boolean;
  readonly activeTurnId: number | null;
  readonly activeTurnKind: "reply" | "clip" | null;
  readonly captureTurnId: number | null;
  readonly captureOrigin: "listening" | "playback" | null;
  /** The start of the speech of a capture with captureOrigin "listening", or null if it is not known. */
  readonly captureStartedAt: number | null;
  /** Null if no agent audio played, or if the text of the last audio is not known (a fallback clip). */
  readonly lastAgentAudio: AgentAudioText | null;
  readonly finalizeAt: number | null;
  readonly nextTurnId: number;
  readonly turnUserText: string;
  /** True when the user text of the turn can have words of the agent. It confirms no action. */
  readonly turnMayBeEcho: boolean;
  /** True after the text guard found an echo in this call. */
  readonly hasEchoText: boolean;
  /** True after a sound with no words stopped a reply (G37). The echo of the agent can be this sound. */
  readonly hasStopWithNoWords: boolean;
  readonly captureFinalText: string;
  readonly heldFinalText: string;
  readonly lastInterimText: string;
  readonly bufferedPartials: readonly string[];
  readonly lastMicAt: number | null;
  readonly micSeq: number;
  readonly speechInProgress: boolean;
  readonly sttTurnOpen: boolean;
  readonly echoSuspect: boolean;
  readonly timerGen: Readonly<Record<TimeoutKey, number>>;
  readonly reqGen: number;
  readonly llmModelIndex: number;
  readonly llmPhaseStartedAt: number | null;
  readonly llmFirstTokenLive: boolean;
  readonly ttsFirstFlushAt: number | null;
  readonly toolUseRetried: boolean;
  readonly pendingToolCallIds: readonly string[];
  readonly ackSentForTurn: boolean;
  readonly ackPlaying: boolean;
  readonly ackSource: AckSource | null;
  readonly modelAckText: string | null;
  readonly ackAudioMs: number | null;
  readonly firstAckByteAt: number | null;
  readonly ackPausedMs: number;
  readonly fallbackPending: boolean;
  readonly fallbackDeferredSource: FallbackDeferredSource | null;
  readonly speakableChars: number;
  readonly sentences: readonly SentenceRecord[];
  readonly sentence1AudioMs: number | null;
  readonly replyAudioMsTotal: number | null;
  /** The interrupted reply that the active turn continues ([PROPOSED G37]), or null. */
  readonly continues: ContinuedReply | null;
  readonly goodbyeTurnId: number | null;
  readonly goodbyeEndReason: EndReason | null;
  /**
   * G32: true while the active turn asks for the end of the call after its playback:
   * the goodbye clip of a goodbye-only turn (G30), or the reply of a turn whose text
   * ends with a goodbye (endsWithGoodbye) when the LLM gave no tool call in the turn.
   */
  readonly closeAfterPlayback: boolean;
  /**
   * G32: the goodbye of the agent played to its end, so the call ends after close_grace.
   * It stays true until a new turn starts (any active turn clears it) or the call ends.
   */
  readonly closeRequested: boolean;
  /**
   * G32: true while the close_grace timer runs: closeRequested, LISTENING, and no capture
   * or an echo-suspect capture.
   */
  readonly closeGracePending: boolean;
  /**
   * G37: true while the continue_reply timer runs: an interrupted reply has a rest, and the state is
   * LISTENING with no capture.
   */
  readonly continueReplyPending: boolean;
}

export type ReducerEvent =
  | {
      readonly type: "SESSION_START";
      readonly at: number;
      readonly timezone: string;
      readonly protocolVersion: number;
    }
  | { readonly type: "PREWARM_DONE"; readonly at: number }
  | {
      readonly type: "PREWARM_FAILED";
      readonly at: number;
      readonly stage: PipelineStage;
      readonly code: string;
      readonly message: string;
    }
  | { readonly type: "MIC_FRAME"; readonly at: number; readonly byteLength: number }
  | {
      readonly type: "VAD_SPEECH_CONFIRM";
      readonly at: number;
      readonly turnId?: number;
      /** The time from the start of the speech to this event. Absent: the shortest confirm time. */
      readonly onsetMs?: number;
    }
  | {
      readonly type: "VOICED_AFTER_REF";
      readonly at: number;
      readonly captureTurnId: number;
      readonly voicedAfterMs: number;
    }
  | {
      readonly type: "VAD_END";
      readonly at: number;
      readonly turnId: number;
      readonly t0Seq: number;
      readonly vadEndMs: number;
      readonly voicedAfterMs?: number;
    }
  | {
      readonly type: "STT_PARTIAL";
      readonly at: number;
      readonly turnId: number;
      readonly text: string;
    }
  | {
      readonly type: "STT_FINAL";
      readonly at: number;
      readonly turnId: number;
      readonly text: string;
      readonly fromFinalize: boolean;
    }
  | {
      readonly type: "LLM_FIRST_TOKEN";
      readonly at: number;
      readonly turnId: number;
      readonly reqGen: number;
    }
  | {
      readonly type: "AGENT_SENTENCE";
      readonly at: number;
      readonly turnId: number;
      readonly reqGen: number;
      readonly idx: number;
      readonly text: string;
    }
  | {
      readonly type: "LLM_TOOL_CALL";
      readonly at: number;
      readonly turnId: number;
      readonly reqGen: number;
      readonly calls: readonly ToolCallRef[];
      readonly preToolText: string;
    }
  | {
      readonly type: "TOOL_RESULT";
      readonly at: number;
      readonly turnId: number;
      readonly reqGen: number;
      readonly callId: string;
      readonly name: string;
      readonly ok: boolean;
      readonly durationMs: number;
      readonly error?: string;
    }
  | {
      readonly type: "TTS_FIRST_FLUSH";
      readonly at: number;
      readonly turnId: number;
      readonly reqGen: number;
    }
  | {
      readonly type: "TTS_FLUSHED";
      readonly at: number;
      readonly turnId: number;
      readonly reqGen: number;
      readonly segment: TtsSegment;
      readonly sentenceIdx: 0;
      readonly audioMs: number;
    }
  | {
      readonly type: "LLM_DONE";
      readonly at: number;
      readonly turnId: number;
      readonly reqGen: number;
      readonly speakableChars: number;
      readonly hasToolCall: boolean;
    }
  | {
      readonly type: "FIRST_AUDIO";
      readonly at: number;
      readonly turnId: number;
      readonly reqGen: number;
    }
  | {
      readonly type: "TTS_AUDIO_CHUNK";
      readonly at: number;
      readonly turnId: number;
      readonly reqGen: number;
      readonly segment: TtsSegment;
    }
  | {
      readonly type: "TTS_DONE";
      readonly at: number;
      readonly turnId: number;
      readonly reqGen: number;
      readonly totalBytes: number;
    }
  | {
      readonly type: "PLAYBACK_DONE";
      readonly at: number;
      readonly turnId: number;
      readonly playedMs: number;
      readonly wsRttMs: number;
    }
  | {
      readonly type: "INTERRUPT";
      readonly at: number;
      readonly turnId: number;
      readonly playedMs: number;
      readonly detectToStopMs: number;
    }
  | {
      readonly type: "RESUME";
      readonly at: number;
      readonly turnId: number;
      readonly playedMs: number;
      readonly pausedMs: number;
    }
  | {
      readonly type: "TIMEOUT";
      readonly at: number;
      readonly key: TimeoutKey;
      readonly turnId?: number;
      readonly gen: number;
    }
  | {
      readonly type: "STAGE_ERROR";
      readonly at: number;
      readonly turnId: number;
      readonly reqGen: number;
      readonly stage: "llm" | "tool" | "tts";
      readonly code: StageErrorCode;
      readonly message: string;
      readonly recoverable: boolean;
      readonly preFirstToken?: boolean;
    }
  | {
      readonly type: "STAGE_ERROR";
      readonly at: number;
      readonly turnId?: number;
      readonly stage: "stt";
      readonly code: StageErrorCode;
      readonly message: string;
      readonly recoverable: boolean;
    }
  | {
      readonly type: "STAGE_ERROR";
      readonly at: number;
      readonly stage: Exclude<PipelineStage, "stt" | "llm" | "tool" | "tts">;
      readonly code: StageErrorCode;
      readonly message: string;
      readonly recoverable: boolean;
    }
  | {
      readonly type: "STT_DROP";
      readonly at: number;
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly type: "TTS_DROP";
      readonly at: number;
      readonly code: string;
      readonly message: string;
    }
  | { readonly type: "TTS_FLUSH_WARNING"; readonly at: number }
  | { readonly type: "END_CALL"; readonly at: number }
  | { readonly type: "WS_CLOSE"; readonly at: number };

export type Effect =
  | { readonly type: "start_prewarm" }
  | { readonly type: "close_providers" }
  | { readonly type: "close_ws"; readonly code: 1000 | 1002 | 1008 | 1011 }
  | {
      readonly type: "send_session_ready";
      readonly sessionId: string;
      readonly timezone: string;
    }
  | { readonly type: "send_state"; readonly state: SessionState }
  | {
      readonly type: "send_transcript_partial";
      readonly turnId: number;
      readonly text: string;
    }
  | {
      readonly type: "send_transcript_final";
      readonly turnId: number;
      readonly text: string;
    }
  | {
      readonly type: "send_agent_text";
      readonly turnId: number;
      readonly idx: number;
      readonly text: string;
    }
  | {
      readonly type: "send_tool_status";
      readonly turnId: number;
      readonly name: string;
      readonly phase: "started" | "succeeded" | "failed";
    }
  | {
      readonly type: "send_audio_start";
      readonly turnId: number;
      readonly kind: AudioStartKind;
    }
  | {
      readonly type: "send_clip";
      readonly turnId: number;
      readonly clip: ClipKind;
      readonly fallbackCause?: FallbackCause;
    }
  | {
      readonly type: "speak_ack_text";
      readonly turnId: number;
      readonly reqGen: number;
      readonly text: string;
    }
  | {
      readonly type: "send_agent_audio_end";
      readonly turnId: number;
    }
  | {
      readonly type: "send_turn_metrics";
      readonly turnId: number;
      readonly outcome: TurnOutcome;
      readonly interrupted: boolean;
    }
  | {
      readonly type: "send_error";
      readonly code: string;
      readonly stage: PipelineStage;
      readonly message: string;
      readonly recoverable: boolean;
    }
  | { readonly type: "send_call_ended"; readonly reason: EndReason }
  | {
      readonly type: "schedule_timeout";
      readonly key: TimeoutKey;
      readonly delayMs: number;
      readonly gen: number;
      readonly turnId?: number;
    }
  | {
      readonly type: "cancel_timeout";
      readonly key: TimeoutKey;
      readonly gen: number;
      readonly turnId?: number;
    }
  | {
      readonly type: "create_turn_abort";
      readonly turnId: number;
      readonly reqGen: number;
    }
  | {
      readonly type: "abort_turn";
      readonly turnId: number;
      readonly reqGen: number;
      readonly clearTts: boolean;
    }
  | { readonly type: "feed_vad"; readonly micSeq: number; readonly at: number }
  | { readonly type: "feed_stt"; readonly micSeq: number }
  | { readonly type: "burst_stt_preroll"; readonly turnId: number }
  | { readonly type: "stt_finalize"; readonly turnId: number }
  | {
      readonly type: "set_echo_reference";
      readonly turnId: number;
      readonly refAt: number;
    }
  | {
      readonly type: "start_llm";
      readonly turnId: number;
      readonly reqGen: number;
      readonly modelIndex: number;
    }
  /** The reply text of a turn with no LLM request ([PROPOSED G37]). stream_llm_tokens comes after it. */
  | {
      readonly type: "queue_reply_sentences";
      readonly turnId: number;
      readonly reqGen: number;
      readonly continuesTurnId: number;
      readonly sentences: readonly string[];
    }
  | {
      readonly type: "stream_llm_tokens";
      readonly turnId: number;
      readonly reqGen: number;
    }
  | {
      readonly type: "flush_chunker";
      readonly turnId: number;
      readonly reqGen: number;
    }
  | {
      readonly type: "run_tools";
      readonly turnId: number;
      readonly reqGen: number;
      readonly calls: readonly ToolCallRef[];
    }
  | {
      readonly type: "fail_pending_tools";
      readonly turnId: number;
      readonly callIds: readonly string[];
      readonly error: string;
    }
  | {
      readonly type: "record_vad_end";
      readonly turnId: number;
      readonly t0Seq: number;
      readonly vadEndMs: number;
    }
  /**
   * The VAD end of a capture that does not get record_vad_end: an echo, or
   * speech while the agent thinks or speaks. Only the call record gets it
   * (the end of the mic range of the turn). The turn timer does not get it.
   */
  | {
      readonly type: "record_mic_end";
      readonly turnId: number;
      readonly t0Seq: number;
    }
  | {
      readonly type: "upsert_user_turn";
      readonly turnId: number;
      readonly text: string;
    }
  | {
      readonly type: "commit_agent_turn";
      readonly turnId: number;
      readonly text: string;
      readonly ackText: string;
      readonly replyText: string;
      readonly playedMs: number;
      readonly interrupted: boolean;
      readonly heardEstimated: boolean;
      /** The interrupted reply that this text continues ([PROPOSED G37]). */
      readonly continues?: ContinuedReply;
    }
  | {
      readonly type: "store_clip_turn";
      readonly turnId: number;
      readonly clip: "fallback" | "goodbye";
      readonly fallbackCause?: FallbackCause;
    }
  | {
      readonly type: "enqueue_tool_call";
      readonly turnId: number;
      readonly callId: string;
      readonly name: string;
      readonly ok: boolean;
      readonly durationMs: number;
      readonly error?: string;
    }
  | {
      readonly type: "flush_turn_metrics";
      readonly turnId: number;
      readonly outcome: TurnOutcome;
      readonly interrupted: boolean;
      readonly excludeFromHistory?: boolean;
      readonly nullT0Seq?: boolean;
    }
  | {
      readonly type: "persist_error";
      readonly turnId: number | null;
      readonly stage: PipelineStage;
      readonly code: string;
      readonly message: string;
      readonly recoverable: boolean;
      readonly at: number;
    }
  | {
      readonly type: "persist_session_end";
      readonly reason: EndReason;
      readonly at: number;
    }
  | {
      readonly type: "log";
      readonly level: "debug" | "info" | "warn" | "error";
      readonly event: string;
      readonly turnId?: number;
      readonly details?: Readonly<Record<string, unknown>>;
    };

export interface ReduceResult {
  readonly state: SessionContext;
  readonly effects: readonly Effect[];
  readonly silentEnd?: true;
}
