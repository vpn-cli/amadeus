import { z } from "zod";
import type { LlmModelEntry, SessionConfig, SessionContext } from "./types.js";

export const LlmProviderSchema = z.enum(["groq", "gemini", "cloudflare", "local"]);

export const LlmReasoningFormatSchema = z.enum(["parsed", "hidden"]);

/** The limits of the optional temperature of a chain entry. */
export const LLM_ENTRY_MIN_TEMPERATURE = 0;
export const LLM_ENTRY_MAX_TEMPERATURE = 2;
/** The limits of the optional maxTokens of a chain entry. */
export const LLM_ENTRY_MIN_MAX_TOKENS = 16;
export const LLM_ENTRY_MAX_MAX_TOKENS = 4096;

export const LlmModelEntrySchema = z.object({
  provider: LlmProviderSchema,
  model: z.string().trim().min(1),
  reasoningEffort: z.string().trim().min(1),
  reasoningFormat: LlmReasoningFormatSchema.optional(),
  temperature: z
    .number()
    .min(LLM_ENTRY_MIN_TEMPERATURE)
    .max(LLM_ENTRY_MAX_TEMPERATURE)
    .optional(),
  maxTokens: z
    .number()
    .int()
    .min(LLM_ENTRY_MIN_MAX_TOKENS)
    .max(LLM_ENTRY_MAX_MAX_TOKENS)
    .optional(),
});

export const LlmModelsSchema = z.array(LlmModelEntrySchema).min(1);

/**
 * Validates and parses an ordered LLM failover chain configuration. An entry
 * with no temperature or maxTokens gets no such key, so the adapter default stays.
 */
export function parseLlmModels(input: unknown): readonly LlmModelEntry[] {
  return LlmModelsSchema.parse(input).map((entry) => ({
    provider: entry.provider,
    model: entry.model,
    reasoningEffort: entry.reasoningEffort,
    ...(entry.reasoningFormat !== undefined
      ? { reasoningFormat: entry.reasoningFormat }
      : {}),
    ...(entry.temperature !== undefined ? { temperature: entry.temperature } : {}),
    ...(entry.maxTokens !== undefined ? { maxTokens: entry.maxTokens } : {}),
  }));
}

/**
 * The default LLM failover chain: 3 Groq models. LLM_MODELS can give a different
 * chain with gemini, cloudflare or local entries (docs/llm-failover.md).
 */
export const DEFAULT_LLM_MODELS: readonly LlmModelEntry[] = parseLlmModels([
  {
    provider: "groq",
    model: "qwen/qwen3.8-27b",
    reasoningEffort: "low",
    reasoningFormat: "parsed",
  },
  {
    provider: "groq",
    model: "openai/gpt-oss-120b",
    reasoningEffort: "low",
    reasoningFormat: "parsed",
  },
  {
    provider: "groq",
    model: "openai/gpt-oss-20b",
    reasoningEffort: "low",
    reasoningFormat: "parsed",
  },
]);

/**
 * G37: the silence after an INTERRUPT that shows a false interruption. A capture belongs to the
 * INTERRUPT if its speech starts in ECHO_TEXT_WINDOW_MS (1500 ms) after it, and the VAD confirms a
 * speech 256 ms after its start. Thus 1756 ms is the minimum. The rest is a margin for slow frames.
 */
export const CONTINUE_REPLY_MS = 2000;

export const DEFAULT_SESSION_CONFIG: SessionConfig = {
  sttFinalMs: 1000,
  llmFirstTokenMs: 2000,
  llmBudgetMs: 3500,
  toolMs: 3000,
  ttsFirstAudioMs: 1500,
  ttsStallMs: 2000,
  ackEndGraceMs: 200,
  goodbyeCloseGraceMs: 1000,
  closeGraceMs: 1500, // G32: onsetConfirmMs (256 ms) plus the network delay must fit in the grace
  continueReplyMs: CONTINUE_REPLY_MS,
  silenceMs: 120_000,
  maxCallMs: 600_000,
  micStallMs: 500,
  llmModels: DEFAULT_LLM_MODELS,
  clips: {
    ack: { bytes: 35_816 },
    fallback: { bytes: 124_198 },
    goodbye: { bytes: 37_312 },
  },
  msPerChar: 65,
  wsRttCapMs: 300,
};

/**
 * Builds the initial IDLE session context for a new session ID.
 */
export function createInitialContext(
  sessionId: string,
  config: SessionConfig = DEFAULT_SESSION_CONFIG,
): SessionContext {
  void config;
  return {
    state: "IDLE",
    sessionId,
    timezone: "",
    prewarming: false,
    activeTurnId: null,
    activeTurnKind: null,
    captureTurnId: null,
    captureOrigin: null,
    captureStartedAt: null,
    lastAgentAudio: null,
    finalizeAt: null,
    nextTurnId: 1,
    turnUserText: "",
    turnMayBeEcho: false,
    hasEchoText: false,
    hasStopWithNoWords: false,
    captureFinalText: "",
    heldFinalText: "",
    lastInterimText: "",
    bufferedPartials: [],
    lastMicAt: null,
    micSeq: 0,
    speechInProgress: false,
    sttTurnOpen: false,
    echoSuspect: false,
    timerGen: {
      stt_final: 0,
      llm_first_token: 0,
      llm_budget: 0,
      tool: 0,
      tts_first_audio: 0,
      tts_stall: 0,
      ack_end: 0,
      goodbye_close: 0,
      close_grace: 0,
      continue_reply: 0,
      silence: 0,
      max_call: 0,
    },
    reqGen: 0,
    llmModelIndex: 0,
    llmPhaseStartedAt: null,
    llmFirstTokenLive: false,
    ttsFirstFlushAt: null,
    toolUseRetried: false,
    pendingToolCallIds: [],
    ackSentForTurn: false,
    ackPlaying: false,
    ackSource: null,
    modelAckText: null,
    ackAudioMs: null,
    firstAckByteAt: null,
    ackPausedMs: 0,
    fallbackPending: false,
    fallbackDeferredSource: null,
    speakableChars: 0,
    sentences: [],
    sentence1AudioMs: null,
    replyAudioMsTotal: null,
    continues: null,
    goodbyeTurnId: null,
    goodbyeEndReason: null,
    closeAfterPlayback: false,
    closeRequested: false,
    closeGracePending: false,
    continueReplyPending: false,
  };
}
