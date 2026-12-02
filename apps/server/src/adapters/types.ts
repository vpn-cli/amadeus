import type { z } from "zod";

export type AdapterStage = "vad" | "stt" | "llm" | "tts" | "tool";

export class AdapterError extends Error {
  readonly stage: AdapterStage;
  readonly code: string;
  readonly retryable: boolean;
  readonly statusCode?: number;

  constructor(params: {
    readonly stage: AdapterStage;
    readonly code: string;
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

// --- STT ---
export type SttEvent =
  | { readonly type: "partial"; readonly turnId: number; readonly text: string }
  | {
      readonly type: "final";
      readonly turnId: number;
      readonly text: string;
      readonly fromFinalize: boolean;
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

export interface TtsAudioChunk {
  readonly type: "audio" | "flushed";
  readonly pcm24k?: Uint8Array;
  readonly flushedChars?: number;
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

// --- Clips ---
export type ClipAssetKind = "ack" | "fallback" | "goodbye";

export interface ClipSource {
  getClip(kind: ClipAssetKind): Uint8Array;
}
