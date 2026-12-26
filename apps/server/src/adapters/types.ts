import type { z } from "zod";

export type AdapterStage = "vad" | "stt" | "llm" | "tts" | "tool";

export const STAGE_ERROR_CODES = {
  // VAD
  VAD_INVALID_WINDOW: "vad_invalid_window",
  VAD_INFERENCE_ERROR: "vad_inference_error",
  VAD_UNEXPECTED_OUTPUT: "vad_unexpected_output",
  VAD_OPEN_FAILED: "vad_open_failed",
  BAD_FRAME_SIZE: "bad_frame_size",
  VAD_ERROR: "vad_error",
  TURN_DETECTOR_ERROR: "turn_detector_error",
  // STT
  STT_DROP: "stt_drop",
  STT_WS_ERROR: "stt_ws_error",
  STT_NOT_OPEN: "stt_not_open",
  STT_CONNECT_FAILED: "stt_connect_failed",
  STT_AUTH_ERROR: "stt_auth_error",
  STT_TIMEOUT: "stt_timeout",
  STT_ERROR: "stt_error",
  // LLM
  LLM_AUTH_ERROR: "llm_auth_error",
  LLM_TOOL_USE_FAILED: "llm_tool_use_failed",
  LLM_BAD_REQUEST: "llm_bad_request",
  LLM_RATE_LIMIT: "llm_rate_limit",
  LLM_NETWORK_ERROR: "llm_network_error",
  LLM_EMPTY_BODY: "llm_empty_body",
  LLM_STREAM_ERROR: "llm_stream_error",
  LLM_MALFORMED_SSE: "llm_malformed_sse",
  LENGTH_NO_OUTPUT: "length_no_output",
  LLM_TIMEOUT: "llm_timeout",
  LLM_ERROR: "llm_error",
  // TTS
  TTS_DROP: "tts_drop",
  TTS_WS_ERROR: "tts_ws_error",
  TTS_NOT_OPEN: "tts_not_open",
  TTS_CONNECT_FAILED: "tts_connect_failed",
  TTS_AUTH_ERROR: "tts_auth_error",
  TTS_TIMEOUT: "tts_timeout",
  TTS_STALL: "tts_stall",
  TTS_ERROR: "tts_error",
  // Tool
  INVALID_TOOL_ARGS: "invalid_tool_args",
  UNKNOWN_TOOL: "unknown_tool",
  ABORTED: "aborted",
  TOOL_ERROR: "tool_error",
  // Protocol / WS / Session fallbacks
  PROTOCOL_ERROR: "protocol_error",
  WS_ERROR: "ws_error",
  SESSION_ERROR: "session_error",
} as const;

export type StageErrorCode =
  (typeof STAGE_ERROR_CODES)[keyof typeof STAGE_ERROR_CODES];

export class AdapterError extends Error {
  readonly stage: AdapterStage;
  readonly code: StageErrorCode;
  readonly retryable: boolean;
  readonly statusCode?: number;

  constructor(params: {
    readonly stage: AdapterStage;
    readonly code: StageErrorCode;
    readonly message: string;
    readonly retryable: boolean;
    readonly statusCode?: number;
    readonly cause?: unknown;
  }) {
    super(params.message, { cause: params.cause });
    this.name = "AdapterError";
    this.stage = params.stage;
    this.code = params.code;
    this.retryable = params.retryable;
    if (params.statusCode !== undefined) {
      this.statusCode = params.statusCode;
    }
  }
}

export interface AdapterClock {
  now(): number;
}

export interface AdapterScheduler {
  schedule(delayMs: number, callback: () => void): () => void;
}

// --- VAD ---
export interface VadSession {
  probability(window512: Float32Array): Promise<number>;
  reset(): void;
  close(): Promise<void>;
}

export interface VadAdapter {
  readonly name: string;
  open(): Promise<VadSession>;
}

export type VadSegmentEvent =
  | {
      readonly type: "speech_confirm";
      readonly seq: number;
      readonly startSeq: number;
    }
  | {
      readonly type: "speech_end";
      readonly seq: number;
      readonly t0Seq: number;
      readonly vadEndMs: number;
    };

export interface VadSegmenter {
  feedFrame(
    pcm16Frame640B: Uint8Array,
    seq: number,
  ): Promise<readonly VadSegmentEvent[]> | readonly VadSegmentEvent[];
  reset(): void;
  close(): Promise<void>;
}

export interface VadSegmenterAdapter {
  readonly name: string;
  open(): Promise<VadSegmenter>;
}

// --- Turn detector ---
export interface TurnDetectorCapabilities {
  /** True if the detector reads the mic audio. False if it reads only the transcript. */
  readonly audio: boolean;
}

export interface TurnDetectorInput {
  readonly turnId: number;
  /** The newest partial transcript of the turn. An empty string if the STT gave no text. */
  readonly transcript: string;
  /** The time in ms from the end of the last voiced VAD window to this request. */
  readonly silenceMs: number;
}

export interface TurnDetectorSession {
  startTurn(turnId: number): void;
  /** One mic frame of the turn: 640 B PCM16LE mono 16 kHz. The runtime calls it only if capabilities.audio is true. */
  push?(pcm16Frame640B: Uint8Array): void;
  /**
   * Gives the probability, from 0 to 1, that the user turn is complete.
   * null means no score. The policy then uses the fixed wait.
   * The call stops promptly when signal aborts.
   */
  score(input: TurnDetectorInput, signal: AbortSignal): Promise<number | null>;
  close(): Promise<void>;
}

export interface TurnDetectorAdapter {
  readonly name: string;
  readonly capabilities: TurnDetectorCapabilities;
  open(): Promise<TurnDetectorSession>;
}

// --- STT ---
export interface SttUsage {
  /** The audio of the turn that the adapter counts for the cost, in ms. It is a total of the turn to this event. */
  readonly audioMs: number;
}

export type SttEvent =
  | { readonly type: "partial"; readonly turnId: number; readonly text: string }
  | {
      readonly type: "final";
      readonly turnId: number;
      readonly text: string;
      readonly fromFinalize: boolean;
      readonly usage?: SttUsage;
    }
  | { readonly type: "error"; readonly error: AdapterError };

export interface SttCapabilities {
  readonly streaming: boolean;
  readonly partials: boolean;
}

export interface SttSessionConfig {
  readonly sampleRate: 16000;
  readonly channels: 1;
  readonly encoding: "linear16";
}

export interface SttSession {
  startTurn(turnId: number): void;
  push(pcm16Frame640B: Uint8Array): void;
  finalize(turnId: number): Promise<void>;
  readonly events: AsyncIterable<SttEvent>;
  keepAlive?(): void;
  close(): Promise<void>;
}

export interface SttAdapter {
  readonly name: string;
  readonly capabilities: SttCapabilities;
  open(cfg: SttSessionConfig): Promise<SttSession>;
}

// --- LLM ---
export interface LlmMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string | null;
  readonly tool_call_id?: string;
  readonly tool_calls?: readonly {
    readonly id: string;
    readonly name: string;
    readonly argumentsJson: string;
  }[];
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parametersJsonSchema: Record<string, unknown>;
}

export type LlmStreamEvent =
  | { readonly type: "token"; readonly text: string }
  | {
      readonly type: "tool_call";
      readonly id: string;
      readonly name: string;
      readonly argumentsJson: string;
    }
  | {
      readonly type: "done";
      readonly finishReason: "stop" | "tool_calls" | "length" | "abort";
      readonly usage?: {
        readonly promptTokens: number;
        readonly completionTokens: number;
        readonly queueTimeMs?: number;
      };
    };

export interface LlmAdapter {
  readonly name: string;
  readonly model: string;
  stream(
    messages: readonly LlmMessage[],
    tools: readonly ToolDefinition[],
    signal: AbortSignal,
  ): AsyncIterable<LlmStreamEvent>;
}

// --- TTS ---
export interface TtsCapabilities {
  readonly streamingInput: boolean;
  readonly supportsClear: boolean;
}

export interface TtsSessionConfig {
  readonly sampleRate: 24000;
  readonly channels: 1;
  readonly encoding: "linear16";
}

export interface TtsUsage {
  /** The characters of the TtsTurn that the adapter counts for the cost. It is a total of the TtsTurn to this chunk. */
  readonly chars: number;
}

export interface TtsAudioChunk {
  readonly type: "audio" | "flushed";
  readonly pcm24k?: Uint8Array;
  readonly flushedChars?: number;
  readonly usage?: TtsUsage;
}

export interface TtsTurn {
  push(text: string): void;
  end(): void;
  readonly audio: AsyncIterable<TtsAudioChunk>;
}

export interface TtsSession {
  startTurn(turnId: number, signal: AbortSignal): TtsTurn;
  ping?(): void;
  close(): Promise<void>;
}

export interface TtsAdapter {
  readonly name: string;
  readonly capabilities: TtsCapabilities;
  open(cfg: TtsSessionConfig): Promise<TtsSession>;
}

// --- Tool ---
export interface ToolContext {
  readonly sessionId: string;
  readonly timezone: string;
  readonly signal: AbortSignal;
}

export interface Tool<TArgs> {
  readonly name: string;
  readonly description: string;
  readonly argsSchema: z.ZodType<TArgs>;
  run(args: TArgs, ctx: ToolContext): Promise<unknown>;
}

export interface ToolExecutor {
  readonly definitions: readonly ToolDefinition[];
  execute(
    name: string,
    argumentsJson: string,
    ctx: ToolContext,
  ): Promise<unknown>;
}

// --- Embeddings ---
export interface EmbeddingsAdapter {
  readonly name: string;
  /** The number of values in each vector. */
  readonly dimension: number;
  /**
   * Gives the vector of one text, with an L2 length of 1. The adapter adds the
   * prefix of the model for the kind of text. Rejects when the signal is aborted.
   */
  embed(text: string, kind: "query" | "passage", signal: AbortSignal): Promise<Float32Array>;
}

// --- Clips ---
export type ClipAssetKind = "ack" | "fallback" | "goodbye";

export interface ClipSource {
  getClip(kind: ClipAssetKind): Uint8Array;
}
