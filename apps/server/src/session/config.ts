import type { SessionConfig, SessionContext } from "./types.js";

export const DEFAULT_SESSION_CONFIG: SessionConfig = {
  sttFinalMs: 1000,
  llmFirstTokenMs: 2000,
  llmBudgetMs: 3500,
  toolMs: 3000,
  ttsFirstAudioMs: 1500,
  ttsStallMs: 2000,
  ackEndGraceMs: 200,
  goodbyeCloseGraceMs: 1000,
  silenceMs: 120_000,
  maxCallMs: 600_000,
  micStallMs: 500,
  llmModels: [
    "openai/gpt-oss-120b",
    "openai/gpt-oss-20b",
    "models/gemini-3.5-flash-lite",
  ],
  clips: {
    ack: { bytes: 28_800 },
    fallback: { bytes: 96_000 },
    goodbye: { bytes: 72_000 },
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
    finalizeAt: null,
    nextTurnId: 1,
    turnUserText: "",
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
    speakableChars: 0,
    sentences: [],
    sentence1AudioMs: null,
    replyAudioMsTotal: null,
    goodbyeTurnId: null,
    goodbyeEndReason: null,
  };
}
