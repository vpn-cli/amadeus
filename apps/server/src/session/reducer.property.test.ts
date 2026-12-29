import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import { isBadPreToolAck } from "../pipeline/pretool-ack.js";
import { createInitialContext, DEFAULT_SESSION_CONFIG } from "./config.js";
import { reduceWithState } from "./emit-state.js";
import {
  isCaptureSttFinalOpen,
  isGoodbyeScopeOpen,
  isListeningIdle,
  isReplyPlaybackOpen,
  isRequestScopeOpen,
  isSessionScopeOpen,
  isThinkingScopeOpen,
  isToolScopeOpen,
  joinTextParts,
} from "./reducer-helpers.js";
import { RESUME_PAUSED_MS_MAX } from "./reducer.js";
import type {
  Effect,
  ReducerEvent,
  SessionContext,
  SessionState,
  TimeoutKey,
} from "./types.js";

// eslint-disable-next-line no-restricted-globals -- read optional FC_SEED and FC_RUNS overrides for property test runs
const { FC_SEED, FC_RUNS } = process.env;
const FC_SEED_VALUE = FC_SEED !== undefined ? Number(FC_SEED) : 20261128;
const FC_RUNS_VALUE = FC_RUNS !== undefined ? Number(FC_RUNS) : 2000;

interface StepSpec {
  readonly choice: number;
  readonly stalePerturb: boolean;
  readonly staleOffset: -1 | 1;
  readonly deltaAt: number;
  readonly textKind: "empty" | "space" | "short" | "long" | "closing" | "goodbye";
  readonly fromFinalize: boolean;
  readonly badFrameLen: boolean;
  readonly badProtocolVer: boolean;
  readonly playedMs: number;
  readonly wsRttMs: number;
  readonly totalBytes: number;
  readonly speakableChars: number;
  readonly callCount: 1 | 2;
  readonly preToolTextKind: "empty" | "nonempty" | "bad";
  readonly badPreToolTextIdx: number;
  readonly ttsSegment: "ack" | "reply";
  readonly toolOk: boolean;
  readonly recoverable: boolean;
  readonly preFirstToken: boolean;
  readonly errorCode: "llm_tool_use_failed" | "llm_rate_limit" | "stt_error";
  readonly audioMs: number;
  readonly pausedMs: number;
}

/** The 8 bad pre-tool texts of the spike R4 report (handoff/out/claimed-check-r4-pretool.txt). */
const BAD_PRE_TOOL_TEXTS: readonly string[] = [
  "I can't answer that without checking the order again, so let me pull it up.",
  "I can't answer that without checking the order again, so let me pull up the latest status for you.",
  "I can't answer that without checking, so let me pull up the latest details for order 1042.",
  "I can't say I checked the order without calling the tool again, so let me pull up the latest status for you right now.",
  "I can't say I checked the order without calling the tool, so let me look that up for you right now.",
  "I can't say I checked the order without calling the tool, so let me pull up the latest status for you right now.",
  "I can't say I checked without calling the tool again, so let me pull up the latest details for order 1042 right now.",
  "I can't say I checked without calling the tool, so let me pull up the latest details for order 1042 right now.",
];

function preToolTextFor(spec: StepSpec): string {
  if (spec.preToolTextKind === "bad") {
    return BAD_PRE_TOOL_TEXTS[spec.badPreToolTextIdx]!;
  }
  return spec.preToolTextKind === "nonempty" ? "Let me check that." : "";
}

const stepSpecArb: fc.Arbitrary<StepSpec> = fc.record({
  choice: fc.integer({ min: 0, max: 999 }),
  stalePerturb: fc.integer({ min: 0, max: 99 }).map((n) => n < 12),
  staleOffset: fc.constantFrom<-1 | 1>(-1, 1),
  deltaAt: fc.integer({ min: 0, max: 700 }),
  textKind: fc.constantFrom<"empty" | "space" | "short" | "long" | "closing" | "goodbye">(
    "empty",
    "space",
    "short",
    "short",
    "short",
    "long",
    "long",
    "long",
    // G32: a text that ends with a goodbye (reply path) and a goodbye-only text (clip path).
    "closing",
    "goodbye",
  ),
  fromFinalize: fc.integer({ min: 0, max: 99 }).map((n) => n < 70),
  badFrameLen: fc.integer({ min: 0, max: 99 }).map((n) => n < 2),
  badProtocolVer: fc.integer({ min: 0, max: 99 }).map((n) => n < 2),
  playedMs: fc.integer({ min: 0, max: 3500 }),
  wsRttMs: fc.integer({ min: 10, max: 450 }),
  totalBytes: fc.constantFrom(48_000, 96_000, 169_920),
  speakableChars: fc.constantFrom(0, 0, 18, 42),
  callCount: fc.constantFrom<1 | 2>(1, 2),
  // G24 (U9): about 20% of the pre-tool texts are bad texts from the spike R4 report.
  preToolTextKind: fc
    .integer({ min: 0, max: 99 })
    .map((n): "empty" | "nonempty" | "bad" =>
      n < 40 ? "empty" : n < 80 ? "nonempty" : "bad",
    ),
  badPreToolTextIdx: fc.integer({ min: 0, max: BAD_PRE_TOOL_TEXTS.length - 1 }),
  ttsSegment: fc.constantFrom<"ack" | "reply">("ack", "reply"),
  toolOk: fc.boolean(),
  recoverable: fc.integer({ min: 0, max: 99 }).map((n) => n < 96),
  preFirstToken: fc.boolean(),
  errorCode: fc.constantFrom<
    "llm_tool_use_failed" | "llm_rate_limit" | "stt_error"
  >("llm_tool_use_failed", "llm_rate_limit", "stt_error"),
  audioMs: fc.constantFrom(400, 1200),
  pausedMs: fc.constantFrom(0, 180, 900, 20_000),
});

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

function pickText(kind: StepSpec["textKind"]): string {
  switch (kind) {
    case "empty":
      return "";
    case "space":
      return "   ";
    case "short":
      return "check order 1042";
    case "long":
      return "Your order 1042 has shipped. It arrives tomorrow.";
    case "closing":
      return "Thanks, that's all.";
    case "goodbye":
      return "Okay, bye.";
  }
}

interface LiveTimer {
  readonly gen: number;
  readonly turnId?: number;
}

function materializeEvent(
  spec: StepSpec,
  state: SessionContext,
  liveTimers: ReadonlyMap<TimeoutKey, LiveTimer>,
  at: number,
  callCounter: { value: number },
): { readonly event: ReducerEvent; readonly wasPerturbedStale: boolean } {
  const c = spec.choice;
  let event: ReducerEvent;
  let wasPerturbedStale = false;

  const liveKeys = [...liveTimers.keys()];
  const nonMaxKeys = liveKeys.filter((k) => k !== "max_call");

  const pickTimeout = (preferred?: TimeoutKey): ReducerEvent => {
    const pool = nonMaxKeys.length > 0 ? nonMaxKeys : liveKeys;
    const key =
      preferred && liveTimers.has(preferred)
        ? preferred
        : pool.length > 0
          ? pool[c % pool.length]!
          : "silence";
    const live = liveTimers.get(key);
    const gen = live ? live.gen : state.timerGen[key];
    const turnId = live?.turnId;
    return {
      type: "TIMEOUT",
      at,
      key,
      gen,
      ...(turnId !== undefined ? { turnId } : {}),
    };
  };

  if (state.state === "IDLE") {
    if (!state.prewarming) {
      if (c < 930) {
        event = {
          type: "SESSION_START",
          at,
          timezone: "Asia/Kolkata",
          protocolVersion: spec.badProtocolVer ? 2 : 1,
        };
      } else if (c < 945) {
        event = { type: "MIC_FRAME", at, byteLength: 640 };
      } else if (c < 970) {
        event = {
          type: "STAGE_ERROR",
          at,
          stage: "stt",
          code: spec.errorCode,
          message: spec.errorCode,
          recoverable: spec.recoverable,
        };
      } else if (c < 985) {
        event = { type: "END_CALL", at };
      } else {
        event = { type: "WS_CLOSE", at };
      }
    } else {
      if (c < 900) {
        event = { type: "PREWARM_DONE", at };
      } else if (c < 920) {
        event = {
          type: "PREWARM_FAILED",
          at,
          stage: "stt",
          code: "connect_failed",
          message: "connect failed",
        };
      } else if (c < 965) {
        event = {
          type: "SESSION_START",
          at,
          timezone: "UTC",
          protocolVersion: 1,
        };
      } else if (c < 985) {
        event = { type: "MIC_FRAME", at, byteLength: 640 };
      } else {
        event = { type: "END_CALL", at };
      }
    }
  } else if (state.state === "LISTENING") {
    if (state.captureTurnId === null) {
      // G32: while close_grace runs, about 30% of the steps fire it and most others are speech that cancels it.
      if (c < 300 && liveTimers.has("close_grace")) {
        event = pickTimeout("close_grace");
      } else if (c < 300 && liveTimers.has("continue_reply")) {
        event = pickTimeout("continue_reply");
      } else if (c < 80) {
        event = {
          type: "MIC_FRAME",
          at,
          byteLength: spec.badFrameLen ? 320 : 640,
        };
      } else if (c < 850) {
        event = { type: "VAD_SPEECH_CONFIRM", at };
      } else if (c < 880 && liveTimers.has("silence")) {
        event = pickTimeout("silence");
      } else if (c < 890 && liveTimers.has("max_call")) {
        event = pickTimeout("max_call");
      } else if (c < 930) {
        event = {
          type: "STAGE_ERROR",
          at,
          stage: "stt",
          code: spec.errorCode,
          message: spec.errorCode,
          recoverable: spec.recoverable,
        };
      } else if (c < 955) {
        event = { type: "STT_DROP", at, code: "stt_drop", message: "drop" };
      } else if (c < 972) {
        event = { type: "TTS_DROP", at, code: "tts_drop", message: "drop" };
      } else if (c < 984) {
        event = { type: "TTS_FLUSH_WARNING", at };
      } else if (c < 990) {
        event = {
          type: "RESUME",
          at,
          turnId: Math.max(1, state.nextTurnId - 1),
          playedMs: spec.playedMs,
          pausedMs: spec.pausedMs,
        };
      } else if (c < 995) {
        event = { type: "END_CALL", at };
      } else {
        event = { type: "WS_CLOSE", at };
      }
    } else {
      const capId = state.captureTurnId;
      // G32 P2: an echo-suspect capture that holds a final of the playback gets more VOICED_AFTER_REF
      // (row 9 must not move the held final into the capture text).
      const heldFromPlayback = state.captureOrigin === "playback" && state.heldFinalText !== "";
      if (state.echoSuspect && (c < 280 || (heldFromPlayback && c < 500))) {
        event = {
          type: "VOICED_AFTER_REF",
          at,
          captureTurnId: capId,
          voicedAfterMs: 110,
        };
      } else if (state.speechInProgress) {
        if (c < 620) {
          event = {
            type: "VAD_END",
            at,
            turnId: capId,
            t0Seq: state.micSeq,
            vadEndMs: 576,
            voicedAfterMs: 50,
          };
        } else if (c < 720) {
          event = {
            type: "STT_PARTIAL",
            at,
            turnId: capId,
            text: pickText("short"),
          };
        } else if (c < 810) {
          event = {
            type: "STT_FINAL",
            at,
            turnId: capId,
            text: pickText(spec.textKind),
            fromFinalize: spec.fromFinalize,
          };
        } else if (c < 890) {
          event = {
            type: "MIC_FRAME",
            at,
            byteLength: spec.badFrameLen ? 320 : 640,
          };
        } else if (c < 940) {
          event = {
            type: "STAGE_ERROR",
            at,
            turnId: capId,
            stage: "stt",
            code: spec.errorCode,
            message: spec.errorCode,
            recoverable: spec.recoverable,
          };
        } else if (c < 978) {
          event = { type: "STT_DROP", at, code: "stt_drop", message: "drop" };
        } else if (c < 988 && liveTimers.has("max_call")) {
          event = pickTimeout("max_call");
        } else if (c < 994) {
          event = { type: "END_CALL", at };
        } else {
          event = { type: "WS_CLOSE", at };
        }
      } else {
        if (c < 780) {
          event = {
            type: "STT_FINAL",
            at,
            turnId: capId,
            text: pickText(spec.textKind),
            fromFinalize: spec.fromFinalize,
          };
        } else if (c < 860 && liveTimers.has("stt_final")) {
          event = pickTimeout("stt_final");
        } else if (c < 910) {
          event = {
            type: "MIC_FRAME",
            at,
            byteLength: spec.badFrameLen ? 320 : 640,
          };
        } else if (c < 950) {
          event = {
            type: "STAGE_ERROR",
            at,
            turnId: capId,
            stage: "stt",
            code: spec.errorCode,
            message: spec.errorCode,
            recoverable: spec.recoverable,
          };
        } else if (c < 978) {
          event = { type: "STT_DROP", at, code: "stt_drop", message: "drop" };
        } else if (c < 988 && liveTimers.has("max_call")) {
          event = pickTimeout("max_call");
        } else if (c < 994) {
          event = { type: "END_CALL", at };
        } else {
          event = { type: "WS_CLOSE", at };
        }
      }
    }
  } else if (state.state === "THINKING") {
    const turnId = state.activeTurnId!;
    const reqGen = state.reqGen;
    if (state.pendingToolCallIds.length > 0) {
      if (c < 380) {
        event = {
          type: "TOOL_RESULT",
          at,
          turnId,
          reqGen,
          callId: state.pendingToolCallIds[0]!,
          name: "get_order_status",
          ok: spec.toolOk,
          durationMs: 4,
        };
      } else if (c < 530) {
        // Row 21: LLM_DONE with speakableChars = 0 while pendingToolCallIds is non-empty
        event = {
          type: "LLM_DONE",
          at,
          turnId,
          reqGen,
          speakableChars: 0,
          hasToolCall: true,
        };
      } else if (c < 660 && liveTimers.has("tool")) {
        event = pickTimeout("tool");
      } else if (
        c < 735 &&
        state.ackPlaying &&
        state.ackSource === "model" &&
        state.ackAudioMs === null
      ) {
        event =
          state.firstAckByteAt === null && c < 700
            ? {
                type: "TTS_AUDIO_CHUNK",
                at,
                turnId,
                reqGen,
                segment: "ack",
              }
            : {
                type: "TTS_FLUSHED",
                at,
                turnId,
                reqGen,
                segment: "ack",
                sentenceIdx: 0,
                audioMs: spec.audioMs,
              };
      } else if (c < 800 && liveTimers.has("ack_end")) {
        event = pickTimeout("ack_end");
      } else if (c < 850) {
        event = { type: "VAD_SPEECH_CONFIRM", at };
      } else if (c < 875 && state.ackSentForTurn) {
        event = {
          type: "INTERRUPT",
          at,
          turnId,
          playedMs: spec.playedMs,
          detectToStopMs: 35,
        };
      } else if (c < 900) {
        event = {
          type: "RESUME",
          at,
          turnId,
          playedMs: spec.playedMs,
          pausedMs: spec.pausedMs,
        };
      } else if (c < 945 && state.captureTurnId !== null) {
        event = {
          type: "STT_FINAL",
          at,
          turnId: state.captureTurnId,
          text: pickText(spec.textKind),
          fromFinalize: spec.fromFinalize,
        };
      } else if (c < 970) {
        event = { type: "TTS_DROP", at, code: "tts_drop", message: "drop" };
      } else if (c < 990) {
        event = {
          type: "STAGE_ERROR",
          at,
          turnId,
          reqGen,
          stage: "llm",
          code: spec.errorCode,
          message: spec.errorCode,
          recoverable: spec.recoverable,
          preFirstToken: spec.preFirstToken,
        };
      } else if (liveTimers.has("max_call")) {
        event = pickTimeout("max_call");
      } else {
        event = {
          type: "STAGE_ERROR",
          at,
          turnId,
          reqGen,
          stage: "llm",
          code: spec.errorCode,
          message: spec.errorCode,
          recoverable: spec.recoverable,
          preFirstToken: spec.preFirstToken,
        };
      }
    } else if (c < 110) {
      event = { type: "LLM_FIRST_TOKEN", at, turnId, reqGen };
    } else if (c < 230) {
      event = {
        type: "AGENT_SENTENCE",
        at,
        turnId,
        reqGen,
        idx: state.sentences.length,
        text: "Your order 1042 has shipped.",
      };
    } else if (c < 350) {
      const calls =
        spec.callCount === 2
          ? [
              { callId: `c-${++callCounter.value}`, name: "get_order_status" },
              { callId: `c-${++callCounter.value}`, name: "get_order_status" },
            ]
          : [{ callId: `c-${++callCounter.value}`, name: "get_order_status" }];
      const preToolText = preToolTextFor(spec);
      event = { type: "LLM_TOOL_CALL", at, turnId, reqGen, calls, preToolText };
    } else if (c < 430) {
      event = { type: "TTS_FIRST_FLUSH", at, turnId, reqGen };
    } else if (c < 490) {
      event = {
        type: "TTS_FLUSHED",
        at,
        turnId,
        reqGen,
        segment: spec.ttsSegment,
        sentenceIdx: 0,
        audioMs: spec.audioMs,
      };
    } else if (c < 540) {
      event = {
        type: "TTS_AUDIO_CHUNK",
        at,
        turnId,
        reqGen,
        segment: "ack",
      };
    } else if (c < 600) {
      event = {
        type: "LLM_DONE",
        at,
        turnId,
        reqGen,
        speakableChars: spec.speakableChars,
        hasToolCall: false,
      };
    } else if (c < 700) {
      event = { type: "FIRST_AUDIO", at, turnId, reqGen };
    } else if (c < 810 && liveTimers.has("tts_first_audio")) {
      event = pickTimeout("tts_first_audio");
    } else if (c < 850 && liveTimers.has("llm_first_token")) {
      event = pickTimeout("llm_first_token");
    } else if (c < 885 && liveTimers.has("llm_budget")) {
      event = pickTimeout("llm_budget");
    } else if (c < 900 && state.ackSentForTurn) {
      event = {
        type: "RESUME",
        at,
        turnId,
        playedMs: spec.playedMs,
        pausedMs: spec.pausedMs,
      };
    } else if (c < 915 && liveTimers.has("ack_end")) {
      event = pickTimeout("ack_end");
    } else if (c < 935 && state.captureTurnId !== null && state.echoSuspect) {
      event = {
        type: "VOICED_AFTER_REF",
        at,
        captureTurnId: state.captureTurnId,
        voicedAfterMs: 80,
      };
    } else if (c < 950) {
      event = { type: "VAD_SPEECH_CONFIRM", at };
    } else if (c < 965 && state.captureTurnId !== null) {
      event = {
        type: "VAD_END",
        at,
        turnId: state.captureTurnId,
        t0Seq: state.micSeq,
        vadEndMs: 576,
      };
    } else if (c < 975) {
      event = {
        type: "STAGE_ERROR",
        at,
        turnId,
        reqGen,
        stage: "llm",
        code: spec.errorCode,
        message: spec.errorCode,
        recoverable: spec.recoverable,
        preFirstToken: spec.preFirstToken,
      };
    } else if (c < 980) {
      event = { type: "TTS_DROP", at, code: "tts_drop", message: "drop" };
    } else if (c < 985) {
      event = { type: "STT_DROP", at, code: "stt_drop", message: "drop" };
    } else if (c < 990) {
      event = { type: "TTS_FLUSH_WARNING", at };
    } else if (liveTimers.has("max_call")) {
      event = pickTimeout("max_call");
    } else {
      event = { type: "TTS_FLUSH_WARNING", at };
    }
  } else if (state.state === "SPEAKING") {
    const turnId = state.activeTurnId!;
    const reqGen = state.reqGen;
    // G32 R2: in the playback of a closing turn, about 40% of the steps start a capture, move it to a held final,
    // and then to more speech after it.
    if (
      c < 400 &&
      state.closeAfterPlayback &&
      (state.captureTurnId === null ||
        (state.heldFinalText === "" ? state.speechInProgress || state.sttTurnOpen : !state.speechInProgress))
    ) {
      event =
        state.captureTurnId === null || state.heldFinalText !== ""
          ? { type: "VAD_SPEECH_CONFIRM", at }
          : state.speechInProgress
            ? { type: "VAD_END", at, turnId: state.captureTurnId, t0Seq: state.micSeq, vadEndMs: 576 }
            : { type: "STT_FINAL", at, turnId: state.captureTurnId, text: pickText(spec.textKind), fromFinalize: true };
    } else if (state.activeTurnKind === "reply") {
      if (c < 230) {
        event = {
          type: "TTS_AUDIO_CHUNK",
          at,
          turnId,
          reqGen,
          segment: spec.ttsSegment === "ack" && c < 35 ? "ack" : "reply",
        };
      } else if (c < 260) {
        event = {
          type: "TTS_FLUSHED",
          at,
          turnId,
          reqGen,
          segment: spec.ttsSegment,
          sentenceIdx: 0,
          audioMs: spec.audioMs,
        };
      } else if (c < 290) {
        event = {
          type: "LLM_TOOL_CALL",
          at,
          turnId,
          reqGen,
          calls: [{ callId: `c-${++callCounter.value}`, name: "get_order_status" }],
          preToolText: preToolTextFor(spec),
        };
      } else if (c < 370) {
        event = {
          type: "TTS_DONE",
          at,
          turnId,
          reqGen,
          totalBytes: spec.totalBytes,
        };
      } else if (c < 450) {
        event = {
          type: "AGENT_SENTENCE",
          at,
          turnId,
          reqGen,
          idx: state.sentences.length,
          text: "It arrives tomorrow.",
        };
      } else if (c < 540 && liveTimers.has("tts_stall")) {
        event = pickTimeout("tts_stall");
      } else if (c < 660) {
        event = {
          type: "PLAYBACK_DONE",
          at,
          turnId,
          playedMs: spec.playedMs,
          wsRttMs: spec.wsRttMs,
        };
      } else if (c < 720) {
        event = {
          type: "INTERRUPT",
          at,
          turnId,
          playedMs: spec.playedMs,
          detectToStopMs: 40,
        };
      } else if (c < 750) {
        event = {
          type: "RESUME",
          at,
          turnId,
          playedMs: spec.playedMs,
          pausedMs: spec.pausedMs,
        };
      } else if (c < 870) {
        event = { type: "VAD_SPEECH_CONFIRM", at };
      } else if (c < 915 && state.captureTurnId !== null) {
        event = {
          type: "VAD_END",
          at,
          turnId: state.captureTurnId,
          t0Seq: state.micSeq,
          vadEndMs: 576,
        };
      } else if (c < 950 && state.captureTurnId !== null) {
        event = {
          type: "STT_FINAL",
          at,
          turnId: state.captureTurnId,
          text: pickText(spec.textKind),
          fromFinalize: spec.fromFinalize,
        };
      } else if (c < 970) {
        event = {
          type: "STAGE_ERROR",
          at,
          turnId,
          reqGen,
          stage: "tts",
          code: spec.errorCode,
          message: spec.errorCode,
          recoverable: spec.recoverable,
        };
      } else if (c < 980) {
        event = { type: "TTS_DROP", at, code: "tts_drop", message: "drop" };
      } else if (c < 990) {
        event = { type: "MIC_FRAME", at, byteLength: 640 };
      } else if (liveTimers.has("max_call")) {
        event = pickTimeout("max_call");
      } else {
        event = { type: "MIC_FRAME", at, byteLength: 640 };
      }
    } else {
      if (c < 260 && liveTimers.has("goodbye_close")) {
        event = pickTimeout("goodbye_close");
      } else if (c < 540) {
        event = {
          type: "PLAYBACK_DONE",
          at,
          turnId,
          playedMs: spec.playedMs,
          wsRttMs: spec.wsRttMs,
        };
      } else if (c < 670) {
        event = {
          type: "INTERRUPT",
          at,
          turnId,
          playedMs: spec.playedMs,
          detectToStopMs: 40,
        };
      } else if (c < 700) {
        event = {
          type: "RESUME",
          at,
          turnId,
          playedMs: spec.playedMs,
          pausedMs: spec.pausedMs,
        };
      } else if (c < 850) {
        event = { type: "VAD_SPEECH_CONFIRM", at };
      } else if (c < 900 && state.captureTurnId !== null) {
        event = {
          type: "VAD_END",
          at,
          turnId: state.captureTurnId,
          t0Seq: state.micSeq,
          vadEndMs: 576,
        };
      } else if (c < 940 && state.captureTurnId !== null) {
        event = {
          type: "STT_FINAL",
          at,
          turnId: state.captureTurnId,
          text: pickText(spec.textKind),
          fromFinalize: spec.fromFinalize,
        };
      } else if (c < 965) {
        event = {
          type: "STAGE_ERROR",
          at,
          turnId,
          reqGen,
          stage: "tts",
          code: spec.errorCode,
          message: spec.errorCode,
          recoverable: spec.recoverable,
        };
      } else if (c < 978) {
        event = { type: "TTS_DROP", at, code: "tts_drop", message: "drop" };
      } else if (c < 990) {
        event = { type: "MIC_FRAME", at, byteLength: 640 };
      } else if (liveTimers.has("max_call")) {
        event = pickTimeout("max_call");
      } else {
        event = { type: "MIC_FRAME", at, byteLength: 640 };
      }
    }
  } else {
    // ENDED: exercise absorbing behavior with varied events
    if (c < 200) {
      event = { type: "END_CALL", at };
    } else if (c < 400) {
      event = { type: "WS_CLOSE", at };
    } else if (c < 600) {
      event = { type: "VAD_SPEECH_CONFIRM", at };
    } else if (c < 700) {
      event = { type: "TIMEOUT", at, key: "silence", gen: 1 };
    } else if (c < 800) {
      event = { type: "RESUME", at, turnId: 1, playedMs: 0, pausedMs: 0 };
    } else {
      event = {
        type: "SESSION_START",
        at,
        timezone: "UTC",
        protocolVersion: 1,
      };
    }
  }

  // Apply ~20% stale perturbation when the event is scoped
  if (spec.stalePerturb && state.state !== "IDLE" && state.state !== "ENDED") {
    switch (event.type) {
      case "VAD_SPEECH_CONFIRM": {
        const badId =
          state.captureTurnId !== null
            ? state.captureTurnId + spec.staleOffset
            : state.nextTurnId;
        event = { ...event, turnId: badId };
        wasPerturbedStale = true;
        break;
      }
      case "VOICED_AFTER_REF":
        event = {
          ...event,
          captureTurnId: event.captureTurnId + spec.staleOffset,
        };
        wasPerturbedStale = true;
        break;
      case "VAD_END":
      case "STT_PARTIAL":
      case "STT_FINAL":
      case "PLAYBACK_DONE":
      case "INTERRUPT":
      case "RESUME":
        event = { ...event, turnId: event.turnId + spec.staleOffset };
        wasPerturbedStale = true;
        break;
      case "LLM_FIRST_TOKEN":
      case "AGENT_SENTENCE":
      case "LLM_TOOL_CALL":
      case "TOOL_RESULT":
      case "TTS_FIRST_FLUSH":
      case "TTS_FLUSHED":
      case "LLM_DONE":
      case "FIRST_AUDIO":
      case "TTS_AUDIO_CHUNK":
      case "TTS_DONE":
        event =
          spec.staleOffset < 0
            ? { ...event, reqGen: event.reqGen - 1 }
            : { ...event, turnId: event.turnId + 1 };
        wasPerturbedStale = true;
        break;
      case "TIMEOUT":
        event = { ...event, gen: event.gen - 1 };
        wasPerturbedStale = true;
        break;
      case "STAGE_ERROR":
        if (
          event.stage === "llm" ||
          event.stage === "tool" ||
          event.stage === "tts"
        ) {
          event =
            spec.staleOffset < 0
              ? { ...event, reqGen: event.reqGen - 1 }
              : { ...event, turnId: event.turnId + spec.staleOffset };
          wasPerturbedStale = true;
        } else if (event.stage === "stt" && event.turnId !== undefined) {
          event = { ...event, turnId: event.turnId + spec.staleOffset };
          wasPerturbedStale = true;
        }
        break;
      default:
        break;
    }
  }

  return { event, wasPerturbedStale };
}

function classifyRow(prev: SessionContext, event: ReducerEvent): number {
  switch (event.type) {
    case "SESSION_START":
      return event.protocolVersion === 1 ? 1 : 2;
    case "PREWARM_DONE":
      return 3;
    case "PREWARM_FAILED":
      return 4;
    case "MIC_FRAME":
      if (event.byteLength !== 640) return 5;
      if (
        prev.lastMicAt !== null &&
        event.at - prev.lastMicAt > DEFAULT_SESSION_CONFIG.micStallMs
      ) {
        return 6;
      }
      return 7;
    case "VAD_SPEECH_CONFIRM":
      return 8;
    case "VOICED_AFTER_REF":
      return 9;
    case "VAD_END":
      return 10;
    case "STT_PARTIAL":
      return 11;
    case "STT_FINAL": {
      if (!event.fromFinalize || prev.speechInProgress) {
        return 13;
      }
      const combined =
        prev.state === "LISTENING"
          ? joinTextParts(
              prev.captureOrigin === "listening" ? prev.turnUserText : "",
              prev.captureFinalText,
              event.text,
            )
          : joinTextParts(prev.captureFinalText, event.text);
      return combined === "" ? 12 : 13;
    }
    case "LLM_FIRST_TOKEN":
      return 14;
    case "AGENT_SENTENCE":
      return 15;
    case "LLM_TOOL_CALL":
      return 16;
    case "TOOL_RESULT":
      return 17;
    case "TTS_FIRST_FLUSH":
      return 18;
    case "TTS_FLUSHED":
      return 19;
    case "LLM_DONE":
      if (event.speakableChars > 0) return 20;
      return prev.pendingToolCallIds.length > 0 ? 21 : 22;
    case "FIRST_AUDIO":
      return 23;
    case "TTS_AUDIO_CHUNK":
      return 24;
    case "TTS_DONE":
      return 25;
    case "PLAYBACK_DONE":
      return 26;
    case "INTERRUPT":
      return 27;
    case "RESUME":
      return 45;
    case "TIMEOUT":
      switch (event.key) {
        case "stt_final":
          return 28;
        case "llm_first_token":
          return 29;
        case "llm_budget":
          return 30;
        case "tool":
          return 31;
        case "tts_first_audio":
          return 32;
        case "tts_stall":
          return 33;
        case "goodbye_close":
          return 34;
        case "silence":
          return 35;
        case "max_call":
          return 36;
        case "ack_end":
          return 44;
        case "close_grace":
          return 46;
        case "continue_reply":
          return 47;
      }
      break;
    case "STAGE_ERROR":
      return event.recoverable ? 37 : 38;
    case "STT_DROP":
      return 39;
    case "TTS_DROP":
      return 40;
    case "TTS_FLUSH_WARNING":
      return 41;
    case "END_CALL":
      return 42;
    case "WS_CLOSE":
      return 43;
  }
}

function getEffectTurnIds(eff: Effect): readonly number[] {
  switch (eff.type) {
    case "send_transcript_partial":
    case "send_transcript_final":
    case "send_agent_text":
    case "send_tool_status":
    case "send_audio_start":
    case "send_clip":
    case "speak_ack_text":
    case "send_agent_audio_end":
    case "send_turn_metrics":
    case "create_turn_abort":
    case "abort_turn":
    case "burst_stt_preroll":
    case "stt_finalize":
    case "set_echo_reference":
    case "start_llm":
    case "stream_llm_tokens":
    case "flush_chunker":
    case "run_tools":
    case "fail_pending_tools":
    case "record_vad_end":
    case "record_mic_end":
    case "upsert_user_turn":
    case "commit_agent_turn":
    case "store_clip_turn":
    case "enqueue_tool_call":
    case "flush_turn_metrics":
      return [eff.turnId];
    case "schedule_timeout":
    case "cancel_timeout":
    case "log":
      return eff.turnId !== undefined ? [eff.turnId] : [];
    case "persist_error":
      return eff.turnId !== null ? [eff.turnId] : [];
    default:
      return [];
  }
}

const TIMER_SCOPE_CHECK: Readonly<
  Record<TimeoutKey, (state: SessionContext) => boolean>
> = {
  stt_final: isCaptureSttFinalOpen,
  llm_first_token: isRequestScopeOpen,
  llm_budget: isRequestScopeOpen,
  tool: isToolScopeOpen,
  tts_first_audio: isThinkingScopeOpen,
  ack_end: isThinkingScopeOpen,
  tts_stall: isReplyPlaybackOpen,
  goodbye_close: isGoodbyeScopeOpen,
  close_grace: (state) => state.closeGracePending,
  continue_reply: (state) => state.continueReplyPending,
  max_call: isSessionScopeOpen,
  silence: (state) => state.state !== "ENDED" && isListeningIdle(state),
};

describe("session reducer — property invariants (G9)", () => {
  const reachedStates = new Map<SessionState, number>();
  const reachedRows = new Map<number, number>();
  const reachedCells = new Map<string, number>();
  const resumeCounts: Record<string, number> = {};
  let totalSteps = 0;
  let staleCount = 0;
  const branchCounts = {
    modelAckStarted: 0,
    clipAckStarted: 0,
    preToolAckDropped: 0,
    toolCallAfterReplyTextThinking: 0,
    toolCallAfterReplyTextSpeaking: 0,
    ackSuppressed: 0,
    provisionalAckEndReplaced: 0,
    provisionalAckEndFired: 0,
    fallbackPendingSetRow37: 0,
    fallbackPendingSetRow39: 0,
    deferredClipAtVadEnd: 0,
    fallbackPendingClearedWithoutClip: 0,
    secondErrorDuringPending: 0,
    closeGraceStarted: 0,
    closeGraceFired: 0,
    closeGraceCancelled: 0,
    closeGraceRestarted: 0,
    continueReplyStarted: 0,
    continueReplyFired: 0,
    continueReplyCancelled: 0,
    sttFinalTimeoutInClose: 0,
    closeFallbackClipCleared: 0,
    closeKeptOpen: 0,
    captureAtPlaybackDone: 0,
    voicedWithHeldFinal: 0,
    closeEligibleTurn: 0,
  };

  afterAll(() => {
    const statesObj = Object.fromEntries(
      [...reachedStates.entries()].sort((a, b) => a[0].localeCompare(b[0])),
    );
    const rowsObj = Object.fromEntries(
      [...reachedRows.entries()].sort((a, b) => a[0] - b[0]),
    );
    const sortedCells = [...reachedCells.entries()].sort((a, b) => {
      const [rowA, stateA] = a[0].split(":");
      const [rowB, stateB] = b[0].split(":");
      const diff = Number(rowA) - Number(rowB);
      return diff !== 0 ? diff : (stateA ?? "").localeCompare(stateB ?? "");
    });
    const cellsObj = Object.fromEntries(sortedCells);
    const lowHitCellsObj = Object.fromEntries(
      sortedCells.filter(([, count]) => count < 20),
    );
    for (const [rowKey, rowCount] of Object.entries(rowsObj)) {
      const cellSum = sortedCells
        .filter(([cellKey]) => cellKey.startsWith(`${rowKey}:`))
        .reduce((sum, [, count]) => sum + count, 0);
      expect(cellSum).toBe(rowCount);
    }
    expect(reachedCells.size).toBe(Object.keys(cellsObj).length);
    console.log(
      `[property-summary] seed=${FC_SEED_VALUE} runs=${FC_RUNS_VALUE} totalSteps=${totalSteps} staleEvents=${staleCount} states=${JSON.stringify(statesObj)} rowsReached=${reachedRows.size}/45 rows=${JSON.stringify(rowsObj)} cellsReached=${reachedCells.size} lowHitCells=${JSON.stringify(lowHitCellsObj)} cells=${JSON.stringify(cellsObj)}`,
    );
    console.log(
      `[property-branches] seed=${FC_SEED_VALUE} ${JSON.stringify(branchCounts)}`,
    );
    console.log(`[property-resume] ${JSON.stringify(resumeCounts)}`);
  });

  it("holds all 22 reducer invariants across state-aware random runs", () => {
    fc.assert(
      fc.property(
        fc.array(stepSpecArb, { minLength: 20, maxLength: 60 }),
        (specs) => {
          let state = createInitialContext(
            "sess-prop",
            DEFAULT_SESSION_CONFIG,
          );
          let at = 1000;
          let lastAllocatedCaptureTurnId = 0;
          const seenLlmPairs = new Set<string>();
          const seenToolPairs = new Set<string>();
          const seenAbortPairs = new Set<string>();
          const liveTimers = new Map<TimeoutKey, LiveTimer>();
          const callCounter = { value: 0 };
          let seenTurnAcks = 0;
          let ackTurnId: number | null = null;
          let provisionalAckEndGen: number | null = null;
          let endedSteps = 0;

          for (const spec of specs) {
            if (state.state === "ENDED") {
              if (endedSteps >= 3) {
                break;
              }
              endedSteps += 1;
            }
            at += spec.deltaAt;
            const prevState = state;
            reachedStates.set(
              prevState.state,
              (reachedStates.get(prevState.state) ?? 0) + 1,
            );
            totalSteps += 1;

            const { event, wasPerturbedStale } = materializeEvent(
              spec,
              prevState,
              liveTimers,
              at,
              callCounter,
            );

            // Snapshot and deep-freeze inputs for immutability + determinism checks.
            const snapshot = structuredClone(prevState);
            const frozenState = deepFreeze(structuredClone(prevState));
            const frozenEvent = deepFreeze(structuredClone(event));

            const res1 = reduceWithState(
              frozenState,
              frozenEvent,
              DEFAULT_SESSION_CONFIG,
            );
            const res2 = reduceWithState(
              frozenState,
              frozenEvent,
              DEFAULT_SESSION_CONFIG,
            );

            // Invariant 5: Determinism
            expect(res2).toEqual(res1);

            // Invariant 6: No mutation
            expect(frozenState).toEqual(snapshot);

            // Invariant 7: ENDED is absorbing
            if (prevState.state === "ENDED") {
              expect(res1.state).toBe(frozenState);
              expect(res1.effects).toEqual([]);
              state = res1.state;
              continue;
            }

            // Invariant 1: captureTurnId allocations strictly increase (THINKING reuse excluded)
            if (
              res1.state.nextTurnId > prevState.nextTurnId &&
              res1.state.captureTurnId !== null &&
              res1.state.captureTurnId !== prevState.captureTurnId
            ) {
              expect(res1.state.captureTurnId).toBeGreaterThan(
                lastAllocatedCaptureTurnId,
              );
              lastAllocatedCaptureTurnId = res1.state.captureTurnId;
            }

            // Invariant 2: (turnId, reqGen) request pair never repeats
            for (const eff of res1.effects) {
              if (eff.type === "start_llm") {
                const key = `${eff.turnId}:${eff.reqGen}`;
                expect(seenLlmPairs.has(key)).toBe(false);
                seenLlmPairs.add(key);
              } else if (eff.type === "run_tools") {
                const key = `${eff.turnId}:${eff.reqGen}`;
                expect(seenToolPairs.has(key)).toBe(false);
                seenToolPairs.add(key);
              } else if (eff.type === "create_turn_abort") {
                const key = `${eff.turnId}:${eff.reqGen}`;
                expect(seenAbortPairs.has(key)).toBe(false);
                seenAbortPairs.add(key);
              }
            }

            // Invariant 3: No effect references an id >= nextTurnId
            for (const eff of res1.effects) {
              for (const tid of getEffectTurnIds(eff)) {
                expect(tid).toBeGreaterThanOrEqual(1);
                expect(tid).toBeLessThan(res1.state.nextTurnId);
              }
            }

            // Invariant 4: Stale event leaves state deep-equal, with at most 1 debug stale log
            const isStaleLog =
              res1.effects.length === 1 &&
              res1.effects[0]?.type === "log" &&
              res1.effects[0].event === "stale_event";
            if (wasPerturbedStale || isStaleLog) {
              staleCount += 1;
              expect(res1.state).toEqual(prevState);
              expect(res1.effects.length).toBeLessThanOrEqual(1);
              if (res1.effects.length === 1) {
                expect(res1.effects[0]).toMatchObject({
                  type: "log",
                  level: "debug",
                  event: "stale_event",
                });
              }
            } else {
              const row = classifyRow(prevState, event);
              reachedRows.set(row, (reachedRows.get(row) ?? 0) + 1);
              const cellKey = `${row}:${prevState.state}`;
              reachedCells.set(cellKey, (reachedCells.get(cellKey) ?? 0) + 1);
            }

            // Invariant 8: At most one current-generation timer per key
            if (
              event.type === "TIMEOUT" &&
              !wasPerturbedStale &&
              !isStaleLog &&
              liveTimers.get(event.key)?.gen === event.gen
            ) {
              liveTimers.delete(event.key);
            }
            for (const eff of res1.effects) {
              if (eff.type === "cancel_timeout") {
                liveTimers.delete(eff.key);
              } else if (eff.type === "schedule_timeout") {
                expect(liveTimers.has(eff.key)).toBe(false);
                expect(eff.gen).toBe(res1.state.timerGen[eff.key]);
                liveTimers.set(eff.key, {
                  gen: eff.gen,
                  ...(eff.turnId !== undefined ? { turnId: eff.turnId } : {}),
                });
              }
            }
            for (const [k, v] of liveTimers.entries()) {
              expect(v.gen).toBe(res1.state.timerGen[k]);
            }

            // Invariant 9: Live silence timer of current gen exists iff state !== ENDED && isListeningIdle(state)
            const shouldHaveSilence =
              res1.state.state !== "ENDED" && isListeningIdle(res1.state);
            if (shouldHaveSilence) {
              expect(liveTimers.get("silence")?.gen).toBe(
                res1.state.timerGen.silence,
              );
            } else {
              expect(liveTimers.has("silence")).toBe(false);
            }

            // Invariant 10: After each transition into THINKING from a different state, speechInProgress is false
            if (
              prevState.state !== "THINKING" &&
              res1.state.state === "THINKING"
            ) {
              expect(res1.state.speechInProgress).toBe(false);
            }

            // Invariant 11: After each step, each live timer belongs to a scope that is open
            for (const key of liveTimers.keys()) {
              expect(TIMER_SCOPE_CHECK[key](res1.state)).toBe(true);
            }

            // Invariant 12: At most one ack per turn (clip or model ack, never both)
            for (const eff of res1.effects) {
              const isClipAck = eff.type === "send_clip" && eff.clip === "ack";
              const isModelAck = eff.type === "speak_ack_text";
              if (isClipAck || isModelAck) {
                if (ackTurnId !== eff.turnId) {
                  ackTurnId = eff.turnId;
                  seenTurnAcks = 0;
                }
                seenTurnAcks += 1;
                expect(seenTurnAcks).toBe(1);
              }
            }

            // Invariant 13: In LISTENING, the fallback clip never starts while speechInProgress is true
            if (
              prevState.state === "LISTENING" &&
              prevState.speechInProgress &&
              event.type !== "VAD_END"
            ) {
              expect(
                res1.effects.some(
                  (e) => e.type === "send_clip" && e.clip === "fallback",
                ),
              ).toBe(false);
            }

            // Invariant 14: fallbackPending is true only in LISTENING
            if (res1.state.fallbackPending) {
              expect(res1.state.state).toBe("LISTENING");
            }

            // Invariant 15: In THINKING, speechInProgress implies captureOrigin === "playback"
            if (
              res1.state.state === "THINKING" &&
              res1.state.speechInProgress
            ) {
              expect(res1.state.captureOrigin).toBe("playback");
            }

            // Invariant 16: In LISTENING, captureTurnId !== null implies sttTurnOpen || speechInProgress
            if (
              res1.state.state === "LISTENING" &&
              res1.state.captureTurnId !== null
            ) {
              expect(
                res1.state.sttTurnOpen || res1.state.speechInProgress,
              ).toBe(true);
            }

            // Invariant 17: 0 <= ackPausedMs <= RESUME_PAUSED_MS_MAX, and ackPausedMs is 0 when no ack plays
            expect(res1.state.ackPausedMs).toBeGreaterThanOrEqual(0);
            expect(res1.state.ackPausedMs).toBeLessThanOrEqual(RESUME_PAUSED_MS_MAX);
            if (!res1.state.ackPlaying) {
              expect(res1.state.ackPausedMs).toBe(0);
            }

            // Invariant 19 (G32): close_grace runs only for a close request, in LISTENING with no capture or an echo-suspect capture
            if (res1.state.closeGracePending) {
              expect(res1.state.closeRequested).toBe(true);
              expect(res1.state.state).toBe("LISTENING");
              expect(res1.state.captureTurnId === null || res1.state.echoSuspect).toBe(true);
            }
            // Invariant 20 (G32): a close request exists only in LISTENING with no active turn
            if (res1.state.closeRequested) {
              expect(res1.state.state).toBe("LISTENING");
              expect(res1.state.activeTurnId).toBeNull();
            }
            if (!prevState.closeGracePending && res1.state.closeGracePending) {
              branchCounts.closeGraceStarted += 1;
              if (prevState.closeRequested) {
                branchCounts.closeGraceRestarted += 1;
              }
            }
            if (event.type === "TIMEOUT" && event.key === "close_grace" && res1.state.state === "ENDED") {
              branchCounts.closeGraceFired += 1;
            }
            if (res1.effects.some((e) => e.type === "log" && e.event === "close_grace_cancelled")) {
              branchCounts.closeGraceCancelled += 1;
            }
            // Invariant 22 (G37): continue_reply starts only at an INTERRUPT or after a capture, and runs only in
            // LISTENING with no capture. While it runs, only its own timeout continues the reply.
            if (res1.state.continueReplyPending) {
              expect(res1.state.state).toBe("LISTENING");
              expect(res1.state.captureTurnId).toBeNull();
              expect(res1.state.lastAgentAudio?.unfinished).toBeDefined();
              if (!prevState.continueReplyPending) {
                expect(event.type === "INTERRUPT" || prevState.captureTurnId !== null).toBe(true);
                branchCounts.continueReplyStarted += 1;
              }
            } else if (prevState.continueReplyPending) {
              if (res1.effects.some((e) => e.type === "queue_reply_sentences")) {
                expect(event).toMatchObject({ type: "TIMEOUT", key: "continue_reply" });
                branchCounts.continueReplyFired += 1;
              } else {
                branchCounts.continueReplyCancelled += 1;
              }
            }
            // Invariant 21 (G32): a live TIMEOUT(stt_final) in LISTENING finds a confirmed capture that is
            // not an echo suspect, and it clears a close request; a fallback clip clears it;
            // PLAYBACK_DONE never starts a turn from a held final; any capture at PLAYBACK_DONE gives no
            // close request (round 8 B); VOICED_AFTER_REF never moves a held final into the capture
            // text (P2); only the row 13 STT_FINAL path of a listening capture with no carried text
            // sets closeAfterPlayback (round 8 A); close_grace runs only with no capture.
            if (
              event.type === "TIMEOUT" &&
              event.key === "stt_final" &&
              prevState.state === "LISTENING" &&
              prevState.captureTurnId !== null &&
              event.turnId === prevState.captureTurnId &&
              event.gen === prevState.timerGen.stt_final
            ) {
              expect(prevState.echoSuspect).toBe(false);
              if (prevState.closeRequested) {
                branchCounts.sttFinalTimeoutInClose += 1;
                expect(res1.state.closeRequested).toBe(false);
              }
            }
            if (
              prevState.closeRequested &&
              res1.effects.some((e) => e.type === "send_clip" && e.clip === "fallback")
            ) {
              branchCounts.closeFallbackClipCleared += 1;
              expect(res1.state.closeAfterPlayback).toBe(false);
              expect(res1.state.closeRequested).toBe(false);
            }
            if (event.type === "PLAYBACK_DONE") {
              expect(res1.effects.some((e) => e.type === "start_llm")).toBe(false);
              const anyCapture =
                prevState.captureTurnId !== null ||
                prevState.heldFinalText !== "" ||
                prevState.finalizeAt !== null ||
                prevState.captureFinalText !== "" ||
                prevState.sttTurnOpen;
              if (prevState.state === "SPEAKING" && res1.state.state === "LISTENING" && anyCapture) {
                branchCounts.captureAtPlaybackDone += 1;
                expect(res1.state.closeRequested).toBe(false);
                expect(res1.state.closeGracePending).toBe(false);
              }
            }
            if (res1.effects.some((e) => e.type === "log" && e.event === "close_kept_open")) {
              branchCounts.closeKeptOpen += 1;
              expect(event.type).toBe("PLAYBACK_DONE");
              expect(prevState.closeAfterPlayback).toBe(true);
              expect(res1.state.closeRequested).toBe(false);
            }
            if (res1.state.closeAfterPlayback) {
              const kept =
                prevState.closeAfterPlayback && prevState.activeTurnId === res1.state.activeTurnId;
              if (!kept) {
                branchCounts.closeEligibleTurn += 1;
                expect(event.type).toBe("STT_FINAL");
                expect(prevState.state).toBe("LISTENING");
                expect(prevState.captureOrigin).toBe("listening");
                expect(prevState.turnUserText).toBe("");
              }
            }
            if (res1.state.closeGracePending) {
              expect(res1.state.captureTurnId).toBeNull();
            }
            if (event.type === "VOICED_AFTER_REF" && prevState.state === "LISTENING") {
              expect(res1.state.state).toBe("LISTENING");
              expect(res1.state.captureFinalText).toBe(prevState.captureFinalText);
              expect(res1.state.heldFinalText).toBe(prevState.heldFinalText);
              expect(res1.effects.some((e) => e.type === "start_llm")).toBe(false);
              if (prevState.echoSuspect && prevState.heldFinalText !== "") {
                branchCounts.voicedWithHeldFinal += 1;
              }
            }

            // Invariant 18: RESUME keeps state, activeTurnId, reqGen and nextTurnId, and gives only log effects
            if (event.type === "RESUME") {
              expect(res1.state.state).toBe(prevState.state);
              expect(res1.state.activeTurnId).toBe(prevState.activeTurnId);
              expect(res1.state.reqGen).toBe(prevState.reqGen);
              expect(res1.state.nextTurnId).toBe(prevState.nextTurnId);
              for (const e of res1.effects) {
                expect(e.type === "log").toBe(true);
              }
              resumeCounts[prevState.state] = (resumeCounts[prevState.state] ?? 0) + 1;
              if (res1.effects.some((e) => e.type === "log" && e.event === "false_interrupt")) {
                resumeCounts.falseInterrupt = (resumeCounts.falseInterrupt ?? 0) + 1;
              }
              if (res1.state.ackPausedMs > prevState.ackPausedMs) {
                resumeCounts.ackDebtAdded = (resumeCounts.ackDebtAdded ?? 0) + 1;
              }
              if (prevState.captureTurnId !== null && res1.state.captureTurnId === null) {
                resumeCounts.captureDiscarded = (resumeCounts.captureDiscarded ?? 0) + 1;
              }
            }
            if (
              event.type === "TIMEOUT" &&
              event.key === "ack_end" &&
              prevState.ackPausedMs > 0 &&
              res1.effects.some((e) => e.type === "schedule_timeout" && e.key === "ack_end")
            ) {
              resumeCounts.ackEndMoved = (resumeCounts.ackEndMoved ?? 0) + 1;
            }

            // G24 (U9): a bad pre-tool text is never spoken as the model ack.
            for (const e of res1.effects) {
              if (e.type === "speak_ack_text") {
                expect(isBadPreToolAck(e.text)).toBe(false);
              }
            }

            // C1 branch counters
            if (!isStaleLog) {
              if (event.type === "LLM_TOOL_CALL") {
                if (res1.effects.some((e) => e.type === "speak_ack_text")) {
                  branchCounts.modelAckStarted += 1;
                  const ackTimer = res1.effects.find(
                    (e) =>
                      e.type === "schedule_timeout" && e.key === "ack_end",
                  );
                  if (ackTimer && ackTimer.type === "schedule_timeout") {
                    provisionalAckEndGen = ackTimer.gen;
                  }
                }
                if (
                  res1.effects.some(
                    (e) => e.type === "send_clip" && e.clip === "ack",
                  )
                ) {
                  branchCounts.clipAckStarted += 1;
                }
                if (
                  res1.effects.some(
                    (e) => e.type === "log" && e.event === "pretool_ack_dropped",
                  )
                ) {
                  branchCounts.preToolAckDropped += 1;
                }
                if (
                  res1.effects.some(
                    (e) =>
                      e.type === "log" &&
                      e.event === "tool_call_after_reply_text",
                  )
                ) {
                  if (prevState.state === "THINKING") {
                    branchCounts.toolCallAfterReplyTextThinking += 1;
                  } else if (prevState.state === "SPEAKING") {
                    branchCounts.toolCallAfterReplyTextSpeaking += 1;
                  }
                }
              }

              if (
                res1.effects.some(
                  (e) => e.type === "log" && e.event === "ack_suppressed",
                )
              ) {
                branchCounts.ackSuppressed += 1;
              }

              if (
                event.type === "TIMEOUT" &&
                event.key === "ack_end" &&
                provisionalAckEndGen !== null &&
                event.gen === provisionalAckEndGen
              ) {
                branchCounts.provisionalAckEndFired += 1;
                provisionalAckEndGen = null;
              } else if (
                res1.effects.some(
                  (e) => e.type === "cancel_timeout" && e.key === "ack_end",
                )
              ) {
                if (
                  event.type === "TTS_FLUSHED" &&
                  provisionalAckEndGen !== null
                ) {
                  branchCounts.provisionalAckEndReplaced += 1;
                }
                provisionalAckEndGen = null;
              } else if (res1.state.state !== "THINKING") {
                provisionalAckEndGen = null;
              }

              if (!prevState.fallbackPending && res1.state.fallbackPending) {
                if (event.type === "STAGE_ERROR") {
                  branchCounts.fallbackPendingSetRow37 += 1;
                } else if (event.type === "STT_DROP") {
                  branchCounts.fallbackPendingSetRow39 += 1;
                }
              }

              if (prevState.fallbackPending) {
                const playedFallback = res1.effects.some(
                  (e) => e.type === "send_clip" && e.clip === "fallback",
                );
                if (event.type === "VAD_END" && playedFallback) {
                  branchCounts.deferredClipAtVadEnd += 1;
                } else if (!res1.state.fallbackPending && !playedFallback) {
                  branchCounts.fallbackPendingClearedWithoutClip += 1;
                } else if (
                  res1.state.fallbackPending &&
                  (event.type === "STAGE_ERROR" || event.type === "STT_DROP")
                ) {
                  branchCounts.secondErrorDuringPending += 1;
                }
              }
            }

            state = res1.state;
          }
        },
      ),
      { seed: FC_SEED_VALUE, numRuns: FC_RUNS_VALUE },
    );
  }, 60_000);

  it("reaches the model-ack, clip-ack and G24 dropped-ack branches", () => {
    expect(branchCounts.modelAckStarted).toBeGreaterThan(0);
    expect(branchCounts.clipAckStarted).toBeGreaterThan(0);
    expect(branchCounts.preToolAckDropped).toBeGreaterThan(0);
  });

  it("reaches the G32 close_grace start, fire, cancel and restart branches", () => {
    expect(branchCounts.closeGraceStarted).toBeGreaterThan(0);
    expect(branchCounts.closeGraceFired).toBeGreaterThan(0);
    expect(branchCounts.closeGraceCancelled).toBeGreaterThan(0);
    expect(branchCounts.closeGraceRestarted).toBeGreaterThan(0);
  });

  it("reaches the G32 branches: TIMEOUT(stt_final) in a close request, a fallback clip that clears it, a capture at PLAYBACK_DONE that keeps the call open, VOICED_AFTER_REF with a held final and a close-eligible turn", () => {
    expect(branchCounts.sttFinalTimeoutInClose).toBeGreaterThan(0);
    expect(branchCounts.closeFallbackClipCleared).toBeGreaterThan(0);
    expect(branchCounts.closeKeptOpen).toBeGreaterThan(0);
    expect(branchCounts.captureAtPlaybackDone).toBeGreaterThan(0);
    expect(branchCounts.voicedWithHeldFinal).toBeGreaterThan(0);
    expect(branchCounts.closeEligibleTurn).toBeGreaterThan(0);
  });
});
