import type {
  AudioStartKind,
  EndReason,
  PipelineStage,
  ServerJsonEvent,
} from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import {
  AdapterError,
  type ClipSource,
  type LlmAdapter,
  type LlmMessage,
  type StageErrorCode,
  type SttAdapter,
  type SttSession,
  type ToolExecutor,
  type TtsAdapter,
  type TtsSession,
  type TtsTurn,
  type TurnDetectorAdapter,
  type VadAdapter,
  type VadSegmenter,
  type VadSegmenterAdapter,
} from "../../adapters/types.js";
import type { TurnTimer } from "../../metrics/turn-timer.js";
import type { TurnPolicyConfig } from "../../vad/turn-policy.js";
import type { CallRecordPort } from "../../record/call-recorder.js";
import {
  BASE_SYSTEM_PROMPT_V3,
  PROMPT_VERSION,
  type ContextPlacement,
} from "../../pipeline/prompt.js";
import type {
  ReducerEvent,
  SessionConfig,
  SessionContext,
} from "../../session/types.js";
import type { Clock } from "../clock.js";
import type { TimerScheduler } from "../timers.js";
import type { TurnDetectorController } from "../turn-detector-controller.js";
import type { TurnStore } from "../turn-store.js";

export const DEFAULT_PROMPT_VERSION = PROMPT_VERSION;

export const DEFAULT_SYSTEM_PROMPT = BASE_SYSTEM_PROMPT_V3;

export interface SessionTransport {
  sendJson(event: ServerJsonEvent): void;
  sendBinary(frame: Uint8Array): void;
  close(code: number, reason: string): void;
  ping?(): void;
  getBufferedAmount?(): number;
}

export interface AudioSinkCallbacks {
  readonly onFirstFrameSent: (
    turnId: number,
    kind: AudioStartKind,
    at: number,
  ) => void;
  /**
   * Called one time for each binary frame, directly after the transport sent it.
   * `pcm24k` is the PCM payload of the frame without the 10 B header.
   */
  readonly onFrameSent?: (
    turnId: number,
    kind: AudioStartKind,
    pcm24k: Uint8Array,
  ) => void;
}

export interface AudioSinkPort {
  sendAudioStart(turnId: number, kind: AudioStartKind): void;
  enqueuePcm(turnId: number, kind: AudioStartKind, pcm24k: Uint8Array): void;
  endTurn(turnId: number): void;
  abortTurn(turnId: number): void;
  /**
   * Accept audio again for a turn id that abortTurn closed. The reducer can
   * abort a reply turn and start it again with the same id (Row 8, merge).
   */
  openTurn?(turnId: number): void;
  drainUnpaced(): void;
  dropAll(): void;
  hasPending(): boolean;
  getTelemetry(): {
    readonly bufferedAmount: number;
    readonly maxBufferedAmount: number;
  };
}

/**
 * The end-of-turn policy with a turn detector. With these options, the VAD
 * segmenter of the call is a PolicyVadSegmenter: it applies
 * decideEndOfTurn(silenceMs, score, policy) at each silent VAD window.
 */
export interface TurnDetectionOptions {
  /** The VAD of the call. It gives the probability of each 512-sample window. */
  readonly vadAdapter: VadAdapter;
  readonly detector: TurnDetectorAdapter;
  readonly policy: TurnPolicyConfig;
  /** The time limit of one score call, in ms. */
  readonly scoreTimeoutMs: number;
}

/** The turn detector state of one call. Only the executors in turn-detector.ts change it. */
export interface TurnDetectorRuntimeState {
  /** The controller of the call. It is null before the open resolves and after a failed open. */
  controller: TurnDetectorController | null;
  /** True after the call end or a failed prewarm. A session that opens after this closes at once. */
  closed: boolean;
  /** True after the first turn_detector_error of the call. */
  errorReported: boolean;
  /** The newest mic frame that the detector session got, and its turn. Null before the first frame. */
  lastFrame: { readonly turnId: number; readonly seq: number } | null;
  /** The turn of the last speech start, or null. */
  turnId: number | null;
}

export interface SessionRuntimeOptions {
  readonly sessionId: string;
  readonly config: SessionConfig;
  readonly clock: Clock;
  readonly scheduler: TimerScheduler;
  readonly logger: FastifyBaseLogger;
  readonly vadAdapter: VadSegmenterAdapter;
  readonly sttAdapter: SttAdapter;
  readonly llmAdapters: readonly LlmAdapter[];
  readonly ttsAdapter: TtsAdapter;
  readonly toolExecutor: ToolExecutor;
  readonly clipSource: ClipSource;
  readonly turnStore: TurnStore;
  readonly turnTimer: TurnTimer;
  readonly transport: SessionTransport;
  readonly createAudioSink?: (callbacks: AudioSinkCallbacks) => AudioSinkPort;
  readonly systemPrompt?: string;
  /** Optional tap that gets the audio and the turn marks of the call. */
  readonly callRecord?: CallRecordPort;
  /**
   * Audio of the agent error clip, PCM16LE mono 24 kHz. It plays in place of the
   * present fallback clip after a failure of the LLM, tool or TTS stage. If it is
   * not set, the present fallback clip plays for each cause.
   */
  readonly agentErrorClip?: Uint8Array;
  /**
   * The end-of-turn policy with a turn detector. If it is not set, the end of
   * a user turn is the fixed wait of the VAD segmenter, as before.
   */
  readonly turnDetection?: TurnDetectionOptions;
  /**
   * Where the time line and the known order IDs line go in each LLM request (G31).
   * Not set: "system_end", at the end of the system prompt, as before.
   */
  readonly contextPlacement?: ContextPlacement;
  /** The history cap of each LLM request, in estimated tokens. Not set: DEFAULT_HISTORY_TOKEN_CAP (1500). */
  readonly historyTokenCap?: number;
}

export interface PendingToolCall {
  readonly callId: string;
  readonly name: string;
  readonly argumentsJson: string;
}

export interface TurnToolContext {
  readonly messages: LlmMessage[];
  readonly pendingCalls: Map<string, PendingToolCall>;
  readonly resultsByCallId: Map<
    string,
    { readonly name: string; readonly json: string }
  >;
  preToolText: string;
  lastAssistantCalls: readonly {
    readonly id: string;
    readonly name: string;
    readonly argumentsJson: string;
  }[];
  hasFollowUp: boolean;
}

export interface LlmEmptyDiagnostics {
  readonly contentChars: number;
  readonly reasoningChars: number;
  readonly toolCallCount: number;
  readonly finishReason: string | null;
  readonly model: string;
  readonly reqGen: number;
}

export interface TurnReplyStream {
  readonly bufferedSentences: string[];
  ttsTurn: TtsTurn | null;
  nextSentenceIdx: number;
  startedTts: boolean;
  endedTts: boolean;
}

export interface RuntimeExecutorContext {
  readonly sessionId: string;
  readonly config: SessionConfig;
  readonly clock: Clock;
  readonly scheduler: TimerScheduler;
  readonly log: FastifyBaseLogger;
  readonly vadAdapter: VadSegmenterAdapter;
  readonly sttAdapter: SttAdapter;
  readonly llmAdapters: readonly LlmAdapter[];
  readonly ttsAdapter: TtsAdapter;
  readonly toolExecutor: ToolExecutor;
  readonly clipSource: ClipSource;
  readonly turnStore: TurnStore;
  readonly turnTimer: TurnTimer;
  readonly transport: SessionTransport;
  readonly audioSink: AudioSinkPort;
  readonly systemPrompt: string;
  /**
   * Audio of the agent error clip, PCM16LE mono 24 kHz. It plays in place of the
   * present fallback clip after a failure of the LLM, tool or TTS stage. If it is
   * not set, the present fallback clip plays for each cause.
   */
  readonly agentErrorClip?: Uint8Array;
  /** The end-of-turn policy with a turn detector. Not set: the path with no detector. */
  readonly turnDetection?: TurnDetectionOptions;
  /** The turn detector state of the call. It is set only with turnDetection. */
  readonly turnDetectorState?: TurnDetectorRuntimeState;
  /** Where the context lines go in each LLM request. Not set: "system_end". */
  readonly contextPlacement?: ContextPlacement;
  /** The history cap of each LLM request, in estimated tokens. Not set: DEFAULT_HISTORY_TOKEN_CAP. */
  readonly historyTokenCap?: number;

  readonly abortControllers: Map<string, AbortController>;
  readonly pendingReplyTexts: Map<string, string>;
  readonly replyStreams: Map<string, TurnReplyStream>;
  readonly knownIdsByTurn: Map<number, Set<string>>;
  readonly toolContexts: Map<number, TurnToolContext>;
  readonly replyFirstSent: Set<string>;
  readonly pendingTtsDone: Map<string, number>;
  readonly activeReplyKeyByTurn: Map<number, string>;
  readonly llmEmptyDiagnostics: Map<number, LlmEmptyDiagnostics>;
  readonly lastLlmPhaseAttempt: Map<
    number,
    { readonly isFollowUp: boolean; readonly modelIndex: number }
  >;
  readonly deferredEndJson: ServerJsonEvent[];

  getKnownOrderIds(): readonly string[];
  recordKnownOrderIds(ids: readonly string[]): void;
  isClosed(): boolean;
  getState(): SessionContext;
  enqueue(event: ReducerEvent): void;
  getMicFrame(seq: number): Uint8Array | undefined;
  burstPrerollFrom(fromSeq: number): readonly {
    readonly seq: number;
    readonly frame: Uint8Array;
  }[];
  getLastSpeechStartSeq(): number;
  setLastSpeechStartSeq(seq: number): void;
  getEchoRefAt(): number | null;
  setEchoRefAt(at: number | null): void;
  isLastSilentEnd(): boolean;
  getEndReason(): EndReason | null;
  setEndReason(reason: EndReason): void;
  getVadSession(): VadSegmenter | null;
  getSttSession(): SttSession | null;
  getTtsSession(): TtsSession | null;
  setSessions(
    vad: VadSegmenter,
    stt: SttSession,
    tts: TtsSession,
  ): void;
  clearSessions(): {
    readonly vad: VadSegmenter | null;
    readonly stt: SttSession | null;
    readonly tts: TtsSession | null;
  };
  isProvidersClosed(): boolean;
  markProvidersClosed(): void;
  setLastPingSentAt(at: number): void;
  getCancelPing(): (() => void) | null;
  setCancelPing(cancel: (() => void) | null): void;
}

/**
 * Builds the composite map key used for per-request abort controllers and reply buffers.
 */
export function makeRequestKey(turnId: number, reqGen: number): string {
  return `${turnId}:${reqGen}`;
}

/**
 * Normalizes an unknown stage error into a structured STAGE_ERROR payload.
 */
export function toStageErrorDetails(
  err: unknown,
  defaultStage: PipelineStage,
): {
  readonly stage: PipelineStage;
  readonly code: StageErrorCode;
  readonly message: string;
  readonly recoverable: boolean;
} {
  if (err instanceof AdapterError) {
    return {
      stage: err.stage,
      code: err.code,
      message: err.message,
      recoverable: err.retryable,
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    stage: defaultStage,
    code: `${defaultStage}_error`,
    message: message || "Unexpected stage error",
    recoverable: true,
  };
}

/**
 * Returns an existing AbortController for `(turnId, reqGen)` or creates one.
 */
export function getOrCreateAbortController(
  ctx: RuntimeExecutorContext,
  turnId: number,
  reqGen: number,
): AbortController {
  const key = makeRequestKey(turnId, reqGen);
  let ac = ctx.abortControllers.get(key);
  if (!ac) {
    ac = new AbortController();
    ctx.abortControllers.set(key, ac);
  }
  return ac;
}

/**
 * Enqueues a normalized STAGE_ERROR event for the active or capture turn.
 */
export function emitStageError(
  ctx: RuntimeExecutorContext,
  defaultStage: PipelineStage,
  err: unknown,
  ids?: {
    readonly turnId?: number | undefined;
    readonly reqGen?: number | undefined;
    readonly preFirstToken?: boolean | undefined;
  },
): void {
  const details = toStageErrorDetails(err, defaultStage);
  const at = ctx.clock.now();
  const state = ctx.getState();

  if (
    details.stage === "llm" ||
    details.stage === "tool" ||
    details.stage === "tts"
  ) {
    const turnId = ids?.turnId ?? state.activeTurnId;
    const reqGen = ids?.reqGen ?? state.reqGen;
    if (turnId === null) {
      return;
    }
    ctx.enqueue({
      type: "STAGE_ERROR",
      at,
      turnId,
      reqGen,
      stage: details.stage,
      code: details.code,
      message: details.message,
      recoverable: details.recoverable,
      ...(ids?.preFirstToken !== undefined
        ? { preFirstToken: ids.preFirstToken }
        : {}),
    });
    return;
  }

  if (details.stage === "stt") {
    const turnId = ids?.turnId ?? state.captureTurnId ?? undefined;
    ctx.enqueue({
      type: "STAGE_ERROR",
      at,
      ...(turnId !== undefined ? { turnId } : {}),
      stage: "stt",
      code: details.code,
      message: details.message,
      recoverable: details.recoverable,
    });
    return;
  }

  ctx.enqueue({
    type: "STAGE_ERROR",
    at,
    stage: details.stage,
    code: details.code,
    message: details.message,
    recoverable: details.recoverable,
  });
}
