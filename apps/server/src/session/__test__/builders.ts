import { DEFAULT_SESSION_CONFIG, createInitialContext } from "../config.js";
import type {
  PipelineStage,
  ReducerEvent,
  SessionContext,
  StageErrorCode,
  TimeoutKey,
  ToolCallRef,
  TtsSegment,
} from "../types.js";

export type ContextOverrides = Omit<Partial<SessionContext>, "timerGen"> & {
  readonly timerGen?: Partial<Readonly<Record<TimeoutKey, number>>>;
};

/**
 * Builds a SessionContext for tests starting from DEFAULT_SESSION_CONFIG.
 */
export function makeContext(overrides: ContextOverrides = {}): SessionContext {
  const base = createInitialContext(
    overrides.sessionId ?? "sess-test",
    DEFAULT_SESSION_CONFIG,
  );
  const { timerGen, ...rest } = overrides;
  return {
    ...base,
    ...rest,
    timerGen: timerGen ? { ...base.timerGen, ...timerGen } : base.timerGen,
  };
}

/**
 * Event factory with a monotonic `at` cursor for tests.
 */
export function createEventFactory(initialAt = 1000, step = 10) {
  let cursor = initialAt;

  const nextAt = (explicitAt?: number): number => {
    if (explicitAt !== undefined) {
      if (explicitAt > cursor) {
        cursor = explicitAt;
      }
      return explicitAt;
    }
    cursor += step;
    return cursor;
  };

  return {
    at(delta = step): number {
      cursor += delta;
      return cursor;
    },
    reset(startAt = initialAt): void {
      cursor = startAt;
    },
    sessionStart(
      opts: {
        readonly timezone?: string;
        readonly protocolVersion?: number;
        readonly at?: number;
      } = {},
    ): Extract<ReducerEvent, { readonly type: "SESSION_START" }> {
      return {
        type: "SESSION_START",
        at: nextAt(opts.at),
        timezone: opts.timezone ?? "Asia/Kolkata",
        protocolVersion: opts.protocolVersion ?? 1,
      };
    },
    prewarmDone(at?: number): Extract<ReducerEvent, { readonly type: "PREWARM_DONE" }> {
      return { type: "PREWARM_DONE", at: nextAt(at) };
    },
    prewarmFailed(opts: {
      readonly stage?: PipelineStage;
      readonly code?: string;
      readonly message?: string;
      readonly at?: number;
    } = {}): Extract<ReducerEvent, { readonly type: "PREWARM_FAILED" }> {
      return {
        type: "PREWARM_FAILED",
        at: nextAt(opts.at),
        stage: opts.stage ?? "stt",
        code: opts.code ?? "prewarm_failed",
        message: opts.message ?? "prewarm error",
      };
    },
    micFrame(
      byteLength = 640,
      at?: number,
    ): Extract<ReducerEvent, { readonly type: "MIC_FRAME" }> {
      return { type: "MIC_FRAME", at: nextAt(at), byteLength };
    },
    vadSpeechConfirm(opts: {
      readonly turnId?: number;
      readonly at?: number;
    } = {}): Extract<ReducerEvent, { readonly type: "VAD_SPEECH_CONFIRM" }> {
      return opts.turnId !== undefined
        ? { type: "VAD_SPEECH_CONFIRM", at: nextAt(opts.at), turnId: opts.turnId }
        : { type: "VAD_SPEECH_CONFIRM", at: nextAt(opts.at) };
    },
    voicedAfterRef(opts: {
      readonly captureTurnId: number;
      readonly voicedAfterMs?: number;
      readonly at?: number;
    }): Extract<ReducerEvent, { readonly type: "VOICED_AFTER_REF" }> {
      return {
        type: "VOICED_AFTER_REF",
        at: nextAt(opts.at),
        captureTurnId: opts.captureTurnId,
        voicedAfterMs: opts.voicedAfterMs ?? 120,
      };
    },
    vadEnd(opts: {
      readonly turnId: number;
      readonly t0Seq?: number;
      readonly vadEndMs?: number;
      readonly voicedAfterMs?: number;
      readonly at?: number;
    }): Extract<ReducerEvent, { readonly type: "VAD_END" }> {
      const base: Extract<ReducerEvent, { readonly type: "VAD_END" }> = {
        type: "VAD_END",
        at: nextAt(opts.at),
        turnId: opts.turnId,
        t0Seq: opts.t0Seq ?? 10,
        vadEndMs: opts.vadEndMs ?? 576,
      };
      return opts.voicedAfterMs !== undefined
        ? { ...base, voicedAfterMs: opts.voicedAfterMs }
        : base;
    },
    sttPartial(opts: {
      readonly turnId: number;
      readonly text: string;
      readonly at?: number;
    }): Extract<ReducerEvent, { readonly type: "STT_PARTIAL" }> {
      return {
        type: "STT_PARTIAL",
        at: nextAt(opts.at),
        turnId: opts.turnId,
        text: opts.text,
      };
    },
    sttFinal(opts: {
      readonly turnId: number;
      readonly text: string;
      readonly fromFinalize?: boolean;
      readonly at?: number;
    }): Extract<ReducerEvent, { readonly type: "STT_FINAL" }> {
      return {
        type: "STT_FINAL",
        at: nextAt(opts.at),
        turnId: opts.turnId,
        text: opts.text,
        fromFinalize: opts.fromFinalize ?? true,
      };
    },
    llmFirstToken(opts: {
      readonly turnId: number;
      readonly reqGen: number;
      readonly at?: number;
    }): Extract<ReducerEvent, { readonly type: "LLM_FIRST_TOKEN" }> {
      return {
        type: "LLM_FIRST_TOKEN",
        at: nextAt(opts.at),
        turnId: opts.turnId,
        reqGen: opts.reqGen,
      };
    },
    agentSentence(opts: {
      readonly turnId: number;
      readonly reqGen: number;
      readonly idx: number;
      readonly text: string;
      readonly at?: number;
    }): Extract<ReducerEvent, { readonly type: "AGENT_SENTENCE" }> {
      return {
        type: "AGENT_SENTENCE",
        at: nextAt(opts.at),
        turnId: opts.turnId,
        reqGen: opts.reqGen,
        idx: opts.idx,
        text: opts.text,
      };
    },
    llmToolCall(opts: {
      readonly turnId: number;
      readonly reqGen: number;
      readonly calls: readonly ToolCallRef[];
      readonly preToolText?: string;
      readonly at?: number;
    }): Extract<ReducerEvent, { readonly type: "LLM_TOOL_CALL" }> {
      return {
        type: "LLM_TOOL_CALL",
        at: nextAt(opts.at),
        turnId: opts.turnId,
        reqGen: opts.reqGen,
        calls: opts.calls,
        preToolText: opts.preToolText ?? "",
      };
    },
    toolResult(opts: {
      readonly turnId: number;
      readonly reqGen: number;
      readonly callId: string;
      readonly name?: string;
      readonly ok?: boolean;
      readonly durationMs?: number;
      readonly at?: number;
    }): Extract<ReducerEvent, { readonly type: "TOOL_RESULT" }> {
      return {
        type: "TOOL_RESULT",
        at: nextAt(opts.at),
        turnId: opts.turnId,
        reqGen: opts.reqGen,
        callId: opts.callId,
        name: opts.name ?? "get_order_status",
        ok: opts.ok ?? true,
        durationMs: opts.durationMs ?? 5,
      };
    },
    ttsFirstFlush(opts: {
      readonly turnId: number;
      readonly reqGen: number;
      readonly at?: number;
    }): Extract<ReducerEvent, { readonly type: "TTS_FIRST_FLUSH" }> {
      return {
        type: "TTS_FIRST_FLUSH",
        at: nextAt(opts.at),
        turnId: opts.turnId,
        reqGen: opts.reqGen,
      };
    },
    ttsFlushed(opts: {
      readonly turnId: number;
      readonly reqGen: number;
      readonly audioMs: number;
      readonly segment?: TtsSegment;
      readonly at?: number;
    }): Extract<ReducerEvent, { readonly type: "TTS_FLUSHED" }> {
      return {
        type: "TTS_FLUSHED",
        at: nextAt(opts.at),
        turnId: opts.turnId,
        reqGen: opts.reqGen,
        segment: opts.segment ?? "reply",
        sentenceIdx: 0,
        audioMs: opts.audioMs,
      };
    },
    llmDone(opts: {
      readonly turnId: number;
      readonly reqGen: number;
      readonly speakableChars: number;
      readonly hasToolCall?: boolean;
      readonly at?: number;
    }): Extract<ReducerEvent, { readonly type: "LLM_DONE" }> {
      return {
        type: "LLM_DONE",
        at: nextAt(opts.at),
        turnId: opts.turnId,
        reqGen: opts.reqGen,
        speakableChars: opts.speakableChars,
        hasToolCall: opts.hasToolCall ?? false,
      };
    },
    firstAudio(opts: {
      readonly turnId: number;
      readonly reqGen: number;
      readonly at?: number;
    }): Extract<ReducerEvent, { readonly type: "FIRST_AUDIO" }> {
      return {
        type: "FIRST_AUDIO",
        at: nextAt(opts.at),
        turnId: opts.turnId,
        reqGen: opts.reqGen,
      };
    },
    ttsAudioChunk(opts: {
      readonly turnId: number;
      readonly reqGen: number;
      readonly segment?: TtsSegment;
      readonly at?: number;
    }): Extract<ReducerEvent, { readonly type: "TTS_AUDIO_CHUNK" }> {
      return {
        type: "TTS_AUDIO_CHUNK",
        at: nextAt(opts.at),
        turnId: opts.turnId,
        reqGen: opts.reqGen,
        segment: opts.segment ?? "reply",
      };
    },
    ttsDone(opts: {
      readonly turnId: number;
      readonly reqGen: number;
      readonly totalBytes: number;
      readonly at?: number;
    }): Extract<ReducerEvent, { readonly type: "TTS_DONE" }> {
      return {
        type: "TTS_DONE",
        at: nextAt(opts.at),
        turnId: opts.turnId,
        reqGen: opts.reqGen,
        totalBytes: opts.totalBytes,
      };
    },
    playbackDone(opts: {
      readonly turnId: number;
      readonly playedMs?: number;
      readonly wsRttMs?: number;
      readonly at?: number;
    }): Extract<ReducerEvent, { readonly type: "PLAYBACK_DONE" }> {
      return {
        type: "PLAYBACK_DONE",
        at: nextAt(opts.at),
        turnId: opts.turnId,
        playedMs: opts.playedMs ?? 1000,
        wsRttMs: opts.wsRttMs ?? 20,
      };
    },
    interrupt(opts: {
      readonly turnId: number;
      readonly playedMs: number;
      readonly detectToStopMs?: number;
      readonly at?: number;
    }): Extract<ReducerEvent, { readonly type: "INTERRUPT" }> {
      return {
        type: "INTERRUPT",
        at: nextAt(opts.at),
        turnId: opts.turnId,
        playedMs: opts.playedMs,
        detectToStopMs: opts.detectToStopMs ?? 40,
      };
    },
    resume(opts: {
      readonly turnId: number;
      readonly playedMs: number;
      readonly pausedMs: number;
      readonly at?: number;
    }): Extract<ReducerEvent, { readonly type: "RESUME" }> {
      return {
        type: "RESUME",
        at: nextAt(opts.at),
        turnId: opts.turnId,
        playedMs: opts.playedMs,
        pausedMs: opts.pausedMs,
      };
    },
    timeout(opts: {
      readonly key: TimeoutKey;
      readonly gen: number;
      readonly turnId?: number;
      readonly at?: number;
    }): Extract<ReducerEvent, { readonly type: "TIMEOUT" }> {
      const base: Extract<ReducerEvent, { readonly type: "TIMEOUT" }> = {
        type: "TIMEOUT",
        at: nextAt(opts.at),
        key: opts.key,
        gen: opts.gen,
      };
      return opts.turnId !== undefined ? { ...base, turnId: opts.turnId } : base;
    },
    stageError(
      opts:
        | {
            readonly stage: "llm" | "tool" | "tts";
            readonly turnId: number;
            readonly reqGen: number;
            readonly preFirstToken?: boolean;
            readonly code: StageErrorCode;
            readonly message?: string;
            readonly recoverable: boolean;
            readonly at?: number;
          }
        | {
            readonly stage: "stt";
            readonly turnId?: number;
            readonly code: StageErrorCode;
            readonly message?: string;
            readonly recoverable: boolean;
            readonly at?: number;
          }
        | {
            readonly stage: Exclude<PipelineStage, "stt" | "llm" | "tool" | "tts">;
            readonly code: StageErrorCode;
            readonly message?: string;
            readonly recoverable: boolean;
            readonly at?: number;
          },
    ): Extract<ReducerEvent, { readonly type: "STAGE_ERROR" }> {
      const at = nextAt(opts.at);
      const message = opts.message ?? opts.code;
      if (opts.stage === "llm" || opts.stage === "tool" || opts.stage === "tts") {
        return {
          type: "STAGE_ERROR",
          at,
          stage: opts.stage,
          turnId: opts.turnId,
          reqGen: opts.reqGen,
          code: opts.code,
          message,
          recoverable: opts.recoverable,
          ...(opts.preFirstToken !== undefined
            ? { preFirstToken: opts.preFirstToken }
            : {}),
        };
      }
      if (opts.stage === "stt") {
        return {
          type: "STAGE_ERROR",
          at,
          stage: "stt",
          code: opts.code,
          message,
          recoverable: opts.recoverable,
          ...(opts.turnId !== undefined ? { turnId: opts.turnId } : {}),
        };
      }
      return {
        type: "STAGE_ERROR",
        at,
        stage: opts.stage,
        code: opts.code,
        message,
        recoverable: opts.recoverable,
      };
    },
    sttDrop(
      opts: { readonly code?: string; readonly message?: string; readonly at?: number } = {},
    ): Extract<ReducerEvent, { readonly type: "STT_DROP" }> {
      return {
        type: "STT_DROP",
        at: nextAt(opts.at),
        code: opts.code ?? "stt_drop",
        message: opts.message ?? "stt socket closed",
      };
    },
    ttsDrop(
      opts: { readonly code?: string; readonly message?: string; readonly at?: number } = {},
    ): Extract<ReducerEvent, { readonly type: "TTS_DROP" }> {
      return {
        type: "TTS_DROP",
        at: nextAt(opts.at),
        code: opts.code ?? "tts_drop",
        message: opts.message ?? "tts socket closed",
      };
    },
    ttsFlushWarning(at?: number): Extract<ReducerEvent, { readonly type: "TTS_FLUSH_WARNING" }> {
      return { type: "TTS_FLUSH_WARNING", at: nextAt(at) };
    },
    endCall(at?: number): Extract<ReducerEvent, { readonly type: "END_CALL" }> {
      return { type: "END_CALL", at: nextAt(at) };
    },
    wsClose(at?: number): Extract<ReducerEvent, { readonly type: "WS_CLOSE" }> {
      return { type: "WS_CLOSE", at: nextAt(at) };
    },
  };
}

export const ev = createEventFactory();
