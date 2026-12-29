import { isBadPreToolAck } from "../pipeline/pretool-ack.js";
import { computeHeardPrefix } from "./heard.js";
import {
  buildEndedCleanup,
  buildSpeakingInterruptEffects,
  cancelCaptureTimers,
  cancelGoodbyeTimers,
  cancelReplyPlaybackTimers,
  cancelRequestTimers,
  cancelSessionTimers,
  cancelThinkingTimers,
  cancelTimeoutEffect,
  cancelToolTimers,
  clearActiveTurnFields,
  clearCaptureFields,
  continuesField,
  endAgentAudio,
  endCaptureWithoutText,
  enterFallbackClip,
  gateListeningFallback,
  ignored,
  isListeningIdle,
  isReplyPlaybackOpen,
  isStageScopeOpen,
  joinTextParts,
  promoteOrContinueCapture,
  scheduleTimeout,
  stale,
  startGoodbyeClip,
  startReplyContinuation,
  startTurn,
  startTurnUnlessEcho,
  unfinishedReplyOf,
} from "./reducer-helpers.js";
import type {
  Effect,
  ReduceResult,
  ReducerEvent,
  SessionConfig,
  SessionContext,
  TimeoutKey,
  UnfinishedReply,
} from "./types.js";

const TURN_TIMER_KEYS: ReadonlySet<TimeoutKey> = new Set([
  "llm_first_token",
  "llm_budget",
  "tool",
  "tts_first_audio",
  "tts_stall",
  "ack_end",
]);

/**
 * The keyAlias field of a stage_error log for the LLM chain entry at index. It is
 * empty when the entry has no key alias, so the log stays as before. The alias is
 * a variable name, never a key value. Error messages do not get it.
 */
function llmKeyAliasField(
  config: SessionConfig,
  index: number,
): { readonly keyAlias?: string } {
  const keyAlias = config.llmModels[index]?.keyAlias;
  return keyAlias !== undefined ? { keyAlias } : {};
}

function duplicateTrigger(
  state: SessionContext,
  eventType: string,
  turnId: number,
  reqGen?: number,
): ReduceResult {
  return {
    state,
    effects: [
      {
        type: "log",
        level: "debug",
        event: "duplicate_trigger",
        turnId,
        details: {
          eventType,
          ...(reqGen !== undefined ? { reqGen } : {}),
        },
      },
    ],
  };
}

function cancelTtsFirstAudioIfLive(
  state: SessionContext,
  turnId: number,
): readonly Effect[] {
  return state.ttsFirstFlushAt !== null
    ? [cancelTimeoutEffect(state, "tts_first_audio", turnId)]
    : [];
}

function checkScopeGuard(
  state: SessionContext,
  event: ReducerEvent,
): ReduceResult | null {
  switch (event.type) {
    case "VAD_SPEECH_CONFIRM":
      if (state.state === "IDLE") {
        return null;
      }
      if (event.turnId !== undefined && event.turnId !== state.captureTurnId) {
        return stale(state, event.type, event.turnId);
      }
      return null;

    case "VOICED_AFTER_REF":
      if (state.state === "IDLE") {
        return null;
      }
      if (
        state.captureTurnId === null ||
        event.captureTurnId !== state.captureTurnId
      ) {
        return stale(state, event.type, event.captureTurnId);
      }
      return null;

    case "VAD_END":
    case "STT_PARTIAL":
    case "STT_FINAL":
      if (state.state === "IDLE") {
        return null;
      }
      if (state.captureTurnId === null || event.turnId !== state.captureTurnId) {
        return stale(state, event.type, event.turnId);
      }
      return null;

    case "PLAYBACK_DONE":
    case "INTERRUPT":
    case "RESUME":
      if (state.state === "IDLE") {
        return null;
      }
      if (state.activeTurnId === null || event.turnId !== state.activeTurnId) {
        return stale(state, event.type, event.turnId);
      }
      return null;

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
      if (state.state === "IDLE") {
        return null;
      }
      if (
        state.activeTurnId === null ||
        event.turnId !== state.activeTurnId ||
        event.reqGen !== state.reqGen
      ) {
        return stale(state, event.type, event.turnId);
      }
      return null;

    case "TIMEOUT": {
      if (state.state === "IDLE") {
        return null;
      }
      if (event.key === "stt_final") {
        if (
          state.captureTurnId === null ||
          event.turnId !== state.captureTurnId ||
          event.gen !== state.timerGen.stt_final
        ) {
          return stale(state, event.type, event.turnId);
        }
        return null;
      }
      if (TURN_TIMER_KEYS.has(event.key)) {
        if (
          state.activeTurnId === null ||
          event.turnId !== state.activeTurnId ||
          event.gen !== state.timerGen[event.key]
        ) {
          return stale(state, event.type, event.turnId);
        }
        return null;
      }
      // Session-scoped timer: silence, max_call, goodbye_close, close_grace, continue_reply
      if (event.gen !== state.timerGen[event.key]) {
        return stale(state, event.type);
      }
      return null;
    }

    case "STAGE_ERROR": {
      if (event.stage === "stt") {
        if (
          event.turnId !== undefined &&
          (state.captureTurnId === null || event.turnId !== state.captureTurnId)
        ) {
          return stale(state, event.type, event.turnId);
        }
        return null;
      }

      if (
        event.stage === "llm" ||
        event.stage === "tool" ||
        event.stage === "tts"
      ) {
        if (
          state.activeTurnId === null ||
          event.turnId !== state.activeTurnId ||
          event.reqGen !== state.reqGen
        ) {
          return stale(state, event.type, event.turnId);
        }
        return null;
      }

      return null;
    }

    default:
      return null;
  }
}

function handleSessionStart(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "SESSION_START" }>,
): ReduceResult {
  if (state.state !== "IDLE") {
    return ignored(state);
  }
  if (event.protocolVersion !== 1) {
    return {
      state: {
        ...state,
        state: "ENDED",
        prewarming: false,
      },
      silentEnd: true,
      effects: [
        {
          type: "log",
          level: "warn",
          event: "protocol_mismatch",
          details: { protocolVersion: event.protocolVersion },
        },
        {
          type: "send_error",
          code: "protocol_mismatch",
          stage: "protocol",
          message: "Unsupported protocol_version",
          recoverable: false,
        },
        {
          type: "persist_error",
          turnId: null,
          stage: "protocol",
          code: "protocol_mismatch",
          message: "Unsupported protocol_version",
          recoverable: false,
          at: event.at,
        },
        {
          type: "persist_session_end",
          reason: "protocol_error",
          at: event.at,
        },
        { type: "close_ws", code: 1002 },
      ],
    };
  }
  if (state.prewarming) {
    return ignored(state);
  }
  return {
    state: {
      ...state,
      timezone: event.timezone,
      prewarming: true,
    },
    effects: [{ type: "start_prewarm" }],
  };
}

function handlePrewarmDone(
  state: SessionContext,
  config: SessionConfig,
): ReduceResult {
  if (state.state !== "IDLE") {
    return ignored(state);
  }
  const maxCallGen = state.timerGen.max_call + 1;
  return {
    state: {
      ...state,
      state: "LISTENING",
      prewarming: false,
      timerGen: {
        ...state.timerGen,
        max_call: maxCallGen,
      },
    },
    effects: [
      {
        type: "send_session_ready",
        sessionId: state.sessionId,
        timezone: state.timezone,
      },
      {
        type: "schedule_timeout",
        key: "max_call",
        delayMs: config.maxCallMs,
        gen: maxCallGen,
      },
    ],
  };
}

function handlePrewarmFailed(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "PREWARM_FAILED" }>,
): ReduceResult {
  if (state.state !== "IDLE") {
    return ignored(state);
  }
  return {
    state: {
      ...state,
      state: "ENDED",
      prewarming: false,
    },
    effects: [
      {
        type: "log",
        level: "error",
        event: "prewarm_failed",
        details: { stage: event.stage, code: event.code },
      },
      {
        type: "send_error",
        code: "internal_error",
        stage: event.stage,
        message: event.message,
        recoverable: false,
      },
      {
        type: "persist_error",
        turnId: null,
        stage: event.stage,
        code: "internal_error",
        message: event.message,
        recoverable: false,
        at: event.at,
      },
      {
        type: "persist_session_end",
        reason: "internal_error",
        at: event.at,
      },
      { type: "send_call_ended", reason: "internal_error" },
      { type: "close_ws", code: 1011 },
    ],
  };
}

function handleMicFrame(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "MIC_FRAME" }>,
  config: SessionConfig,
): ReduceResult {
  if (state.state === "IDLE") {
    return {
      state: {
        ...state,
        state: "ENDED",
        prewarming: false,
      },
      silentEnd: true,
      effects: [
        {
          type: "log",
          level: "warn",
          event: "bad_sequence",
          details: { byteLength: event.byteLength },
        },
        {
          type: "send_error",
          code: "bad_sequence",
          stage: "protocol",
          message: "Received mic audio before session_ready",
          recoverable: false,
        },
        {
          type: "persist_error",
          turnId: null,
          stage: "protocol",
          code: "bad_sequence",
          message: "Received mic audio before session_ready",
          recoverable: false,
          at: event.at,
        },
        {
          type: "persist_session_end",
          reason: "protocol_error",
          at: event.at,
        },
        { type: "close_ws", code: 1002 },
      ],
    };
  }

  if (event.byteLength !== 640) {
    const cleanup = buildEndedCleanup(state);
    const effects: Effect[] = [
      ...cleanup.effects,
      {
        type: "log",
        level: "warn",
        event: "bad_frame_size",
        details: { byteLength: event.byteLength },
      },
      {
        type: "send_error",
        code: "bad_frame_size",
        stage: "protocol",
        message: "Expected 640-byte mic audio frame",
        recoverable: false,
      },
      {
        type: "persist_error",
        turnId: state.activeTurnId ?? state.captureTurnId,
        stage: "protocol",
        code: "bad_frame_size",
        message: "Expected 640-byte mic audio frame",
        recoverable: false,
        at: event.at,
      },
      {
        type: "persist_session_end",
        reason: "protocol_error",
        at: event.at,
      },
      { type: "close_providers" },
      { type: "close_ws", code: 1002 },
    ];

    return {
      state: cleanup.state,
      silentEnd: true,
      effects,
    };
  }

  const effects: Effect[] = [];
  if (
    state.lastMicAt !== null &&
    event.at - state.lastMicAt > config.micStallMs
  ) {
    effects.push({
      type: "log",
      level: "warn",
      event: "mic_stall",
      details: { gapMs: event.at - state.lastMicAt },
    });
  }
  const seq = state.micSeq;
  effects.push({ type: "feed_vad", micSeq: seq, at: event.at });
  if (state.sttTurnOpen) {
    effects.push({ type: "feed_stt", micSeq: seq });
  }

  return {
    state: {
      ...state,
      micSeq: seq + 1,
      lastMicAt: event.at,
    },
    effects,
  };
}

function abortThinkingAndMerge(
  state: SessionContext,
  options: { readonly flushBufferedPartials: boolean },
): ReduceResult {
  const activeTurnId = state.activeTurnId!;
  const nextReqGen = state.reqGen + 1;
  const effects: Effect[] = [];

  if (options.flushBufferedPartials && state.captureTurnId !== null) {
    for (const partial of state.bufferedPartials) {
      effects.push({
        type: "send_transcript_partial",
        turnId: state.captureTurnId,
        text: partial,
      });
    }
  }

  effects.push({
    type: "abort_turn",
    turnId: activeTurnId,
    reqGen: nextReqGen,
    clearTts: false,
  });
  effects.push(...cancelThinkingTimers(state, activeTurnId));

  let captureTurnId: number;
  let nextTurnId = state.nextTurnId;

  if (!state.ackSentForTurn) {
    captureTurnId = activeTurnId;
  } else {
    if (state.captureTurnId !== null) {
      captureTurnId = state.captureTurnId;
    } else {
      captureTurnId = nextTurnId;
      nextTurnId += 1;
    }
    effects.push({
      type: "flush_turn_metrics",
      turnId: activeTurnId,
      outcome: "aborted",
      interrupted: false,
      excludeFromHistory: true,
    });
  }

  const carriedUserText = state.turnUserText;
  const nextState: SessionContext = {
    ...clearActiveTurnFields(state),
    state: "LISTENING",
    captureTurnId,
    captureOrigin: "listening",
    captureStartedAt: null,
    nextTurnId,
    turnUserText: carriedUserText,
    finalizeAt: null,
    bufferedPartials: [],
    speechInProgress: true,
    sttTurnOpen: true,
    echoSuspect: false,
    reqGen: nextReqGen,
  };

  if (!options.flushBufferedPartials) {
    effects.push({ type: "burst_stt_preroll", turnId: captureTurnId });
  }

  return { state: nextState, effects };
}

/** VAD_SPEECH_CONFIRM comes at the earliest this time after the start of the speech (8 windows of 32 ms). */
const VAD_ONSET_CONFIRM_MS = 256;

function handleVadSpeechConfirm(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "VAD_SPEECH_CONFIRM" }>,
): ReduceResult {
  if (state.state === "IDLE") {
    return ignored(state);
  }
  if (state.state === "SPEAKING") {
    if (state.goodbyeTurnId !== null) {
      return ignored(state);
    }
    let captureTurnId = state.captureTurnId;
    let nextTurnId = state.nextTurnId;
    let captureOrigin = state.captureOrigin;
    if (captureTurnId === null) {
      captureTurnId = nextTurnId;
      nextTurnId += 1;
      captureOrigin = "playback";
    }
    return {
      state: {
        ...state,
        captureTurnId,
        captureOrigin,
        nextTurnId,
        speechInProgress: true,
        sttTurnOpen: true,
      },
      effects: [{ type: "burst_stt_preroll", turnId: captureTurnId }],
    };
  }
  if (state.state === "THINKING") {
    if (state.ackPlaying) {
      let captureTurnId = state.captureTurnId;
      let nextTurnId = state.nextTurnId;
      let captureOrigin = state.captureOrigin;
      if (captureTurnId === null) {
        captureTurnId = nextTurnId;
        nextTurnId += 1;
        captureOrigin = "playback";
      }
      return {
        state: {
          ...state,
          captureTurnId,
          captureOrigin,
          nextTurnId,
          speechInProgress: true,
          sttTurnOpen: true,
        },
        effects: [{ type: "burst_stt_preroll", turnId: captureTurnId }],
      };
    }
    return abortThinkingAndMerge(state, { flushBufferedPartials: false });
  }

  // LISTENING
  let captureTurnId = state.captureTurnId;
  let nextTurnId = state.nextTurnId;
  let captureOrigin = state.captureOrigin;
  let captureStartedAt = state.captureStartedAt;

  if (captureTurnId === null) {
    captureTurnId = nextTurnId;
    nextTurnId += 1;
    captureOrigin = "listening";
    captureStartedAt = event.at - (event.onsetMs ?? VAD_ONSET_CONFIRM_MS);
  }

  const effects: Effect[] = [
    ...cancelCaptureTimers(state),
    { type: "burst_stt_preroll", turnId: captureTurnId },
  ];

  return {
    state: {
      ...state,
      captureTurnId,
      captureOrigin,
      captureStartedAt,
      nextTurnId,
      finalizeAt: null,
      speechInProgress: true,
      sttTurnOpen: true,
    },
    effects,
  };
}

function handleVoicedAfterRef(state: SessionContext): ReduceResult {
  if (state.state === "IDLE" || state.state === "SPEAKING") {
    return ignored(state);
  }
  if (state.state === "LISTENING") {
    if (!state.echoSuspect) {
      return ignored(state);
    }
    const turnId = state.captureTurnId!;
    const effects: Effect[] = state.bufferedPartials.map((text) => ({
      type: "send_transcript_partial",
      turnId,
      text,
    }));
    return {
      state: {
        ...state,
        echoSuspect: false,
        bufferedPartials: [],
      },
      effects,
    };
  }
  // THINKING
  if (!state.echoSuspect) {
    return ignored(state);
  }
  return abortThinkingAndMerge(state, { flushBufferedPartials: true });
}

function handleVadEnd(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "VAD_END" }>,
  config: SessionConfig,
): ReduceResult {
  if (state.state === "IDLE") {
    return ignored(state);
  }
  const captureTurnId = state.captureTurnId!;
  // The end of the mic range of the capture in the call record, for a VAD end
  // with no record_vad_end: an echo, or speech in THINKING or SPEAKING.
  const recordMicEnd: Effect = {
    type: "record_mic_end",
    turnId: captureTurnId,
    t0Seq: event.t0Seq,
  };

  if (state.state === "LISTENING") {
    if (state.fallbackPending) {
      const deferredSource = state.fallbackDeferredSource ?? "stage_error";
      const recordVadEnd: Effect = {
        type: "record_vad_end",
        turnId: captureTurnId,
        t0Seq: event.t0Seq,
        vadEndMs: event.vadEndMs,
      };
      const cleared: SessionContext = {
        ...clearCaptureFields(state),
        fallbackPending: false,
        fallbackDeferredSource: null,
        turnUserText: "",
      };
      return enterFallbackClip(
        cleared,
        deferredSource,
        "stt",
        captureTurnId,
        "failed",
        [recordVadEnd],
        { skipLog: true },
      );
    }

    if (state.echoSuspect) {
      return {
        state: clearCaptureFields(state),
        effects: [
          { type: "stt_finalize", turnId: captureTurnId },
          recordMicEnd,
          {
            type: "log",
            level: "debug",
            event: "echo_discarded",
            turnId: captureTurnId,
            details: {
              voicedAfterMs: event.voicedAfterMs ?? null,
            },
          },
        ],
      };
    }

    if (!state.speechInProgress && state.finalizeAt !== null) {
      return duplicateTrigger(state, event.type, captureTurnId);
    }

    const sttFinalGen = state.timerGen.stt_final + 1;
    return {
      state: {
        ...state,
        speechInProgress: false,
        finalizeAt: event.at,
        timerGen: {
          ...state.timerGen,
          stt_final: sttFinalGen,
        },
      },
      effects: [
        { type: "stt_finalize", turnId: captureTurnId },
        {
          type: "record_vad_end",
          turnId: captureTurnId,
          t0Seq: event.t0Seq,
          vadEndMs: event.vadEndMs,
        },
        {
          type: "schedule_timeout",
          key: "stt_final",
          delayMs: config.sttFinalMs,
          gen: sttFinalGen,
          turnId: captureTurnId,
        },
      ],
    };
  }

  if (state.state === "THINKING") {
    if (state.captureOrigin !== "playback") {
      return ignored(state);
    }
    if (state.echoSuspect) {
      return {
        state: clearCaptureFields(state),
        effects: [
          { type: "stt_finalize", turnId: captureTurnId },
          recordMicEnd,
          {
            type: "log",
            level: "debug",
            event: "echo_discarded",
            turnId: captureTurnId,
            details: {
              voicedAfterMs: event.voicedAfterMs ?? null,
            },
          },
        ],
      };
    }
    return {
      state: {
        ...state,
        speechInProgress: false,
        finalizeAt: event.at,
      },
      effects: [{ type: "stt_finalize", turnId: captureTurnId }, recordMicEnd],
    };
  }

  // SPEAKING
  const effects: Effect[] = [];
  if (state.sttTurnOpen) {
    effects.push({ type: "stt_finalize", turnId: captureTurnId });
  }
  effects.push(recordMicEnd);
  return {
    state: {
      ...state,
      speechInProgress: false,
      finalizeAt: state.sttTurnOpen ? event.at : state.finalizeAt,
    },
    effects,
  };
}

function handleSttPartial(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "STT_PARTIAL" }>,
): ReduceResult {
  if (state.state === "IDLE") {
    return ignored(state);
  }
  if (state.state === "LISTENING") {
    if (state.echoSuspect) {
      return {
        state: {
          ...state,
          lastInterimText: event.text,
          bufferedPartials: [...state.bufferedPartials, event.text],
        },
        effects: [],
      };
    }
    return {
      state: {
        ...state,
        lastInterimText: event.text,
      },
      effects: [
        {
          type: "send_transcript_partial",
          turnId: state.captureTurnId!,
          text: event.text,
        },
      ],
    };
  }
  if (state.state === "THINKING" && state.captureOrigin !== "playback") {
    return ignored(state);
  }
  return {
    state: {
      ...state,
      lastInterimText: event.text,
      bufferedPartials: [...state.bufferedPartials, event.text],
    },
    effects: [],
  };
}

function applySegmentFinal(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "STT_FINAL" }>,
  extraEffects: readonly Effect[] = [],
): ReduceResult {
  const nextCaptureFinal = joinTextParts(state.captureFinalText, event.text);
  const shouldBuffer = state.state !== "LISTENING" || state.echoSuspect;

  if (shouldBuffer) {
    return {
      state: {
        ...state,
        captureFinalText: nextCaptureFinal,
        ...(nextCaptureFinal !== ""
          ? { bufferedPartials: [...state.bufferedPartials, nextCaptureFinal] }
          : {}),
      },
      effects: [...extraEffects],
    };
  }

  const effects: Effect[] = [...extraEffects];
  if (nextCaptureFinal !== "") {
    effects.push({
      type: "send_transcript_partial",
      turnId: state.captureTurnId!,
      text: nextCaptureFinal,
    });
  }
  return {
    state: {
      ...state,
      captureFinalText: nextCaptureFinal,
    },
    effects,
  };
}

function handleSttFinal(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "STT_FINAL" }>,
  config: SessionConfig,
): ReduceResult {
  if (state.state === "IDLE") {
    return ignored(state);
  }

  if (state.state === "THINKING" && state.captureOrigin !== "playback") {
    return ignored(state);
  }

  if (state.state === "LISTENING" && state.fallbackPending) {
    return {
      state,
      effects: [
        {
          type: "log",
          level: "debug",
          event: "fallback_pending_stt_final",
          turnId: state.captureTurnId!,
          details: { fromFinalize: event.fromFinalize },
        },
      ],
    };
  }

  if (!event.fromFinalize) {
    return applySegmentFinal(state, event);
  }

  if (state.speechInProgress) {
    return applySegmentFinal(state, event, [
      {
        type: "log",
        level: "debug",
        event: "finalize_during_speech",
        turnId: state.captureTurnId!,
      },
    ]);
  }

  if (state.state === "LISTENING") {
    const preEffects: Effect[] = [...cancelCaptureTimers(state)];

    // [DECIDED G2, G7] turnUserText applies only to listening-origin captures; captureFinalText applies to both.
    const prefix =
      state.captureOrigin === "listening" ? state.turnUserText : "";
    const combined = joinTextParts(prefix, state.captureFinalText, event.text);

    if (combined === "") {
      return endCaptureWithoutText(state, preEffects);
    }

    // [PROPOSED G32] Only this path can end the call after the turn: the text comes from real STT
    // finals of a listening capture, and no aborted turn carried text into it (abortThinkingAndMerge).
    const closeEligible =
      state.captureOrigin === "listening" && state.turnUserText === "";
    return startTurnUnlessEcho(state, combined, event.at, config, preEffects, {
      closeEligible,
    });
  }

  // THINKING (playback-origin) and SPEAKING: [DECIDED G2, G7] judged on (captureFinalText + text)
  const playbackCombined = joinTextParts(state.captureFinalText, event.text);
  if (playbackCombined === "") {
    return {
      state: {
        ...state,
        captureTurnId: null,
        captureOrigin: null,
        finalizeAt: null,
        captureFinalText: "",
        heldFinalText: "",
        lastInterimText: "",
        bufferedPartials: [],
        sttTurnOpen: false,
        echoSuspect: false,
      },
      effects: [],
    };
  }

  return {
    state: {
      ...state,
      heldFinalText: playbackCombined,
      captureFinalText: "",
      sttTurnOpen: false,
    },
    effects: [],
  };
}

function handleLlmFirstToken(state: SessionContext): ReduceResult {
  if (state.state !== "THINKING") {
    return ignored(state);
  }
  const turnId = state.activeTurnId!;
  return {
    state: state.llmFirstTokenLive
      ? { ...state, llmFirstTokenLive: false }
      : state,
    effects: [
      ...cancelRequestTimers(state, turnId),
      { type: "stream_llm_tokens", turnId, reqGen: state.reqGen },
    ],
  };
}

function handleAgentSentence(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "AGENT_SENTENCE" }>,
): ReduceResult {
  if (state.state !== "THINKING" && state.state !== "SPEAKING") {
    return ignored(state);
  }
  const turnId = state.activeTurnId!;
  const outIdx =
    state.ackSource === "model" ? state.sentences.length + 1 : event.idx;
  return {
    state: {
      ...state,
      sentences: [...state.sentences, { idx: outIdx, text: event.text }],
    },
    effects: [
      { type: "send_agent_text", turnId, idx: outIdx, text: event.text },
    ],
  };
}

function toolCallAfterReplyText(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "LLM_TOOL_CALL" }>,
): ReduceResult {
  const turnId = state.activeTurnId!;
  const toolNames = event.calls.map((c) => c.name);
  return {
    // [PROPOSED G32] A tool call in the turn keeps the call open, also when the tool does not run.
    state: state.closeAfterPlayback
      ? { ...state, closeAfterPlayback: false }
      : state,
    effects: [
      {
        type: "log",
        level: "warn",
        event: "tool_call_after_reply_text",
        turnId,
        details: { tools: toolNames },
      },
      {
        type: "persist_error",
        turnId,
        stage: "llm",
        code: "tool_call_after_reply_text",
        message: "tool_call_after_reply_text",
        recoverable: true,
        at: event.at,
      },
    ],
  };
}

function handleLlmToolCall(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "LLM_TOOL_CALL" }>,
  config: SessionConfig,
): ReduceResult {
  if (state.state === "SPEAKING") {
    if (state.activeTurnKind !== "reply") {
      return ignored(state);
    }
    return toolCallAfterReplyText(state, event);
  }
  if (state.state !== "THINKING") {
    return ignored(state);
  }
  const turnId = state.activeTurnId!;
  if (state.pendingToolCallIds.length > 0) {
    return duplicateTrigger(state, event.type, turnId, state.reqGen);
  }
  if (state.ttsFirstFlushAt !== null) {
    return toolCallAfterReplyText(state, event);
  }
  const effects: Effect[] = [
    ...cancelRequestTimers(state, turnId),
    { type: "run_tools", turnId, reqGen: state.reqGen, calls: event.calls },
  ];

  let nextState: SessionContext = {
    ...state,
    llmFirstTokenLive: false,
    pendingToolCallIds: event.calls.map((c) => c.callId),
    closeAfterPlayback: false, // [PROPOSED G32] a tool call keeps the call open
  };

  const toolTimer = scheduleTimeout(nextState, "tool", config.toolMs, turnId);
  nextState = toolTimer.state;
  effects.push(toolTimer.effect);

  for (const call of event.calls) {
    effects.push({
      type: "send_tool_status",
      turnId,
      name: call.name,
      phase: "started",
    });
  }

  if (!nextState.ackSentForTurn) {
    // G24: a bad pre-tool text is treated as empty, so the clip ack plays (G16 empty-text path).
    const dropBadAck =
      event.preToolText.trim() !== "" && isBadPreToolAck(event.preToolText);
    if (dropBadAck) {
      effects.push({
        type: "log",
        level: "info",
        event: "pretool_ack_dropped",
        turnId,
        details: { reqGen: state.reqGen, text: event.preToolText },
      });
    }
    if (event.preToolText.trim() !== "" && !dropBadAck) {
      const ackDelayMs =
        config.ttsFirstAudioMs +
        event.preToolText.length * config.msPerChar +
        config.ackEndGraceMs;
      const ackTimer = scheduleTimeout(nextState, "ack_end", ackDelayMs, turnId);
      nextState = {
        ...ackTimer.state,
        ackSentForTurn: true,
        ackPlaying: true,
        ackSource: "model",
        modelAckText: event.preToolText,
        ackAudioMs: null,
        firstAckByteAt: null,
      };
      effects.push(
        { type: "send_agent_text", turnId, idx: 0, text: event.preToolText },
        { type: "send_audio_start", turnId, kind: "ack" },
        {
          type: "speak_ack_text",
          turnId,
          reqGen: state.reqGen,
          text: event.preToolText,
        },
        ackTimer.effect,
      );
    } else {
      const ackDelayMs = config.clips.ack.bytes / 48 + config.ackEndGraceMs;
      const ackTimer = scheduleTimeout(nextState, "ack_end", ackDelayMs, turnId);
      nextState = {
        ...ackTimer.state,
        ackSentForTurn: true,
        ackPlaying: true,
        ackSource: "clip",
        modelAckText: null,
        ackAudioMs: null,
        firstAckByteAt: null,
      };
      effects.push(
        { type: "send_audio_start", turnId, kind: "ack" },
        { type: "send_clip", turnId, clip: "ack" },
        ackTimer.effect,
      );
    }
  } else if (event.preToolText.trim() !== "") {
    effects.push({
      type: "log",
      level: "debug",
      event: "ack_suppressed",
      turnId,
      details: { textLength: event.preToolText.length },
    });
  }

  return { state: nextState, effects };
}

function handleToolResult(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "TOOL_RESULT" }>,
  config: SessionConfig,
): ReduceResult {
  if (state.state !== "THINKING") {
    return ignored(state);
  }
  if (!state.pendingToolCallIds.includes(event.callId)) {
    return stale(state, event.type, event.turnId);
  }

  const turnId = state.activeTurnId!;
  const remaining = state.pendingToolCallIds.filter((id) => id !== event.callId);
  const effects: Effect[] = [
    {
      type: "send_tool_status",
      turnId,
      name: event.name,
      phase: event.ok ? "succeeded" : "failed",
    },
    {
      type: "enqueue_tool_call",
      turnId,
      callId: event.callId,
      name: event.name,
      ok: event.ok,
      durationMs: event.durationMs,
    },
    ...(event.ok
      ? []
      : [
          {
            type: "persist_error" as const,
            turnId,
            stage: "tool" as const,
            code: "tool_error",
            message: event.error ? `${event.name}: ${event.error}` : event.name,
            recoverable: true,
            at: event.at,
          },
        ]),
  ];

  let nextState: SessionContext = {
    ...state,
    pendingToolCallIds: remaining,
  };

  if (remaining.length === 0) {
    effects.push(
      ...cancelToolTimers(nextState, turnId),
      ...cancelTtsFirstAudioIfLive(nextState, turnId),
    );
    const nextReqGen = nextState.reqGen + 1;
    nextState = {
      ...nextState,
      reqGen: nextReqGen,
      llmModelIndex: 0,
      llmFirstTokenLive: true,
      ttsFirstFlushAt: null,
      toolUseRetried: false,
      llmPhaseStartedAt: event.at,
    };
    const firstTokenTimer = scheduleTimeout(
      nextState,
      "llm_first_token",
      config.llmFirstTokenMs,
      turnId,
    );
    nextState = firstTokenTimer.state;
    const budgetTimer = scheduleTimeout(
      nextState,
      "llm_budget",
      config.llmBudgetMs,
      turnId,
    );
    nextState = budgetTimer.state;

    effects.push(
      { type: "start_llm", turnId, reqGen: nextReqGen, modelIndex: 0 },
      firstTokenTimer.effect,
      budgetTimer.effect,
    );
  }

  return { state: nextState, effects };
}

function handleTtsFirstFlush(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "TTS_FIRST_FLUSH" }>,
  config: SessionConfig,
): ReduceResult {
  if (state.state !== "THINKING") {
    return ignored(state);
  }
  const turnId = state.activeTurnId!;
  if (state.ttsFirstFlushAt !== null) {
    return duplicateTrigger(state, event.type, turnId, state.reqGen);
  }
  const timer = scheduleTimeout(
    {
      ...state,
      ttsFirstFlushAt: event.at,
    },
    "tts_first_audio",
    config.ttsFirstAudioMs,
    turnId,
  );
  return { state: timer.state, effects: [timer.effect] };
}

function handleTtsFlushed(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "TTS_FLUSHED" }>,
  config: SessionConfig,
): ReduceResult {
  if (event.segment === "ack") {
    if (state.state !== "THINKING") {
      return ignored(state);
    }
    const turnId = state.activeTurnId!;
    const withAudioMs: SessionContext = {
      ...state,
      ackAudioMs: event.audioMs,
    };
    if (state.ackPlaying && state.ackSource === "model") {
      const cancelPrev = cancelTimeoutEffect(withAudioMs, "ack_end", turnId);
      const delayMs =
        state.firstAckByteAt !== null
          ? Math.max(
              0,
              state.firstAckByteAt +
                event.audioMs +
                config.ackEndGraceMs -
                event.at,
            )
          : config.ackEndGraceMs;
      const ackTimer = scheduleTimeout(withAudioMs, "ack_end", delayMs, turnId);
      return {
        state: ackTimer.state,
        effects: [cancelPrev, ackTimer.effect],
      };
    }
    return { state: withAudioMs, effects: [] };
  }

  if (state.state !== "THINKING" && state.state !== "SPEAKING") {
    return ignored(state);
  }
  return {
    state: {
      ...state,
      sentence1AudioMs: event.audioMs,
    },
    effects: [],
  };
}

function handleLlmDone(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "LLM_DONE" }>,
): ReduceResult {
  if (state.state !== "THINKING" && state.state !== "SPEAKING") {
    return ignored(state);
  }
  const turnId = state.activeTurnId!;

  if (event.speakableChars > 0) {
    return {
      state: {
        ...state,
        speakableChars: state.speakableChars + event.speakableChars,
      },
      effects: [{ type: "flush_chunker", turnId, reqGen: state.reqGen }],
    };
  }

  if (state.state === "SPEAKING") {
    return ignored(state);
  }

  if (state.pendingToolCallIds.length > 0) {
    return ignored(state);
  }

  // Row 22: empty LLM completion -> fallback clip
  const nextReqGen = state.reqGen + 1;
  const preEffects: Effect[] = [
    { type: "abort_turn", turnId, reqGen: nextReqGen, clearTts: false },
    ...cancelThinkingTimers(state, turnId),
  ];
  const cleared: SessionContext = {
    ...clearActiveTurnFields(state),
    reqGen: nextReqGen,
  };
  return enterFallbackClip(
    cleared,
    "llm_empty",
    "llm",
    turnId,
    "fallback",
    preEffects,
  );
}

function outOfOrderLog(
  state: SessionContext,
  eventType: "FIRST_AUDIO" | "TTS_AUDIO_CHUNK",
  event: { readonly turnId: number; readonly reqGen: number },
): Effect {
  return {
    type: "log",
    level: "warn",
    event: "out_of_order_event",
    turnId: state.activeTurnId!,
    details: {
      eventType,
      turnId: event.turnId,
      reqGen: event.reqGen,
      activeTurnId: state.activeTurnId,
      activeReqGen: state.reqGen,
    },
  };
}

function handleFirstAudio(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "FIRST_AUDIO" }>,
  config: SessionConfig,
): ReduceResult {
  if (state.state !== "THINKING") {
    return ignored(state);
  }
  const turnId = state.activeTurnId!;
  const effects: Effect[] = [...cancelThinkingTimers(state, turnId)];
  if (state.llmFirstTokenLive) {
    effects.push(outOfOrderLog(state, "FIRST_AUDIO", event));
  }
  const preCleared: SessionContext = {
    ...state,
    state: "SPEAKING",
    ackPlaying: false,
    ackPausedMs: 0,
    echoSuspect: false, // [DECIDED G1]
    llmFirstTokenLive: false,
    ttsFirstFlushAt: null,
    turnUserText: "",
  };
  const stallTimer = scheduleTimeout(
    preCleared,
    "tts_stall",
    config.ttsStallMs,
    turnId,
  );
  effects.push(
    { type: "send_audio_start", turnId, kind: "reply" },
    stallTimer.effect,
  );
  return {
    state: stallTimer.state,
    effects,
  };
}

function handleTtsAudioChunk(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "TTS_AUDIO_CHUNK" }>,
  config: SessionConfig,
): ReduceResult {
  if (event.segment === "ack") {
    if (
      state.state === "THINKING" &&
      state.ackPlaying &&
      state.ackSource === "model" &&
      state.firstAckByteAt === null
    ) {
      return {
        state: {
          ...state,
          firstAckByteAt: event.at,
        },
        effects: [],
      };
    }
    return ignored(state);
  }

  if (state.state !== "SPEAKING" || state.activeTurnKind !== "reply") {
    return ignored(state);
  }
  const turnId = state.activeTurnId!;
  if (!isReplyPlaybackOpen(state)) {
    return {
      state,
      effects: [outOfOrderLog(state, "TTS_AUDIO_CHUNK", event)],
    };
  }
  const cancelPrev = cancelReplyPlaybackTimers(state, turnId);
  const stallTimer = scheduleTimeout(
    state,
    "tts_stall",
    config.ttsStallMs,
    turnId,
  );
  return {
    state: stallTimer.state,
    effects: [...cancelPrev, stallTimer.effect],
  };
}

function handleTtsDone(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "TTS_DONE" }>,
): ReduceResult {
  if (state.state !== "SPEAKING") {
    return ignored(state);
  }
  const turnId = state.activeTurnId!;
  return {
    state: {
      ...state,
      replyAudioMsTotal: event.totalBytes / 48,
    },
    effects: [
      ...cancelReplyPlaybackTimers(state, turnId),
      { type: "send_agent_audio_end", turnId },
    ],
  };
}

function handlePlaybackDone(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "PLAYBACK_DONE" }>,
  config: SessionConfig,
): ReduceResult {
  if (state.state !== "SPEAKING") {
    return ignored(state);
  }
  const turnId = state.activeTurnId!;

  if (state.goodbyeTurnId === turnId) {
    const reason = state.goodbyeEndReason ?? "user_end_call";
    const effects: Effect[] = [
      ...cancelGoodbyeTimers(state),
      ...cancelSessionTimers(state),
    ];
    effects.push(
      { type: "persist_session_end", reason, at: event.at },
      { type: "close_providers" },
      { type: "send_call_ended", reason },
      { type: "close_ws", code: 1000 },
    );
    return {
      state: {
        ...clearActiveTurnFields(state),
        state: "ENDED",
        goodbyeTurnId: null,
        goodbyeEndReason: null,
      },
      effects,
    };
  }

  const effects: Effect[] = [];
  // [PROPOSED G32] The goodbye clip of a goodbye-only turn asks for the end of the call.
  let closeRequested =
    state.activeTurnKind === "clip" && state.closeAfterPlayback;
  let playedText: string | null = null;
  if (state.activeTurnKind === "reply") {
    effects.push(...cancelReplyPlaybackTimers(state, turnId));
    const ackText =
      state.ackSource === "model" ? (state.modelAckText ?? "") : "";
    const replyText = state.sentences.map((s) => s.text).join(" ");
    const fullText = joinTextParts(ackText, replyText);
    playedText = fullText;
    effects.push(
      {
        type: "commit_agent_turn",
        turnId,
        text: fullText,
        ackText,
        replyText,
        playedMs: event.playedMs,
        interrupted: false,
        heardEstimated: false,
        ...continuesField(state),
      },
      {
        type: "flush_turn_metrics",
        turnId,
        outcome: "ok",
        interrupted: false,
      },
      {
        type: "send_turn_metrics",
        turnId,
        outcome: "ok",
        interrupted: false,
      },
    );
    // [PROPOSED G32] A reply with a question keeps the call open.
    closeRequested = state.closeAfterPlayback && !fullText.includes("?");
  }

  // [PROPOSED G32] The row 26 echo rules apply to a playback capture as before, and no turn
  // starts from it. G32 ends a call only with clear proof: any capture at PLAYBACK_DONE is no
  // clear proof of the end. Then the call stays open: no close request, and the silence timer
  // applies.
  const baseNext = endAgentAudio(clearActiveTurnFields(state), playedText, event.at);
  if (closeRequested && hasPlaybackCapture(baseNext)) {
    closeRequested = false;
    effects.push({
      type: "log",
      level: "info",
      event: "close_kept_open",
      turnId,
      details: { captureTurnId: baseNext.captureTurnId },
    });
  }
  const listening = playbackDoneToListening(baseNext, event, config, effects);
  if (!closeRequested) {
    return listening;
  }
  // [PROPOSED G32] Here the state is LISTENING with no capture, so the derived close-grace rule
  // (applyCloseGrace) starts close_grace.
  return {
    state: { ...listening.state, closeRequested: true },
    effects: [
      ...listening.effects,
      { type: "log", level: "info", event: "close_requested", turnId },
    ],
  };
}

/**
 * [PROPOSED G32] A capture from the playback, or a result of one: an open capture, a held final,
 * a pending final, a partial result or an open STT turn. Also a held goodbye is such a capture.
 */
function hasPlaybackCapture(state: SessionContext): boolean {
  return (
    state.captureTurnId !== null ||
    state.heldFinalText !== "" ||
    state.finalizeAt !== null ||
    state.captureFinalText !== "" ||
    state.sttTurnOpen
  );
}

/** Row 26 after the turn commit: the state goes back to LISTENING ([DECIDED R4, R9, R11]). */
function playbackDoneToListening(
  baseNext: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "PLAYBACK_DONE" }>,
  config: SessionConfig,
  effects: Effect[],
): ReduceResult {
  if (baseNext.captureOrigin === "playback" && baseNext.captureTurnId !== null) {
    if (baseNext.speechInProgress) {
      const refAt = Math.max(
        0,
        event.at - Math.min(event.wsRttMs, config.wsRttCapMs) / 2,
      );
      effects.push({
        type: "set_echo_reference",
        turnId: baseNext.captureTurnId,
        refAt,
      });
      return {
        state: {
          ...baseNext,
          state: "LISTENING",
          echoSuspect: true,
        },
        effects,
      };
    }

    if (baseNext.heldFinalText !== "") {
      effects.push({
        type: "log",
        level: "debug",
        event: "held_final_discarded",
        turnId: baseNext.captureTurnId,
      });
    }
    const cleared = clearCaptureFields(baseNext);
    return {
      state: {
        ...cleared,
        state: "LISTENING",
      },
      effects,
    };
  }

  return {
    state: {
      ...baseNext,
      state: "LISTENING",
    },
    effects,
  };
}

function handleInterrupt(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "INTERRUPT" }>,
  config: SessionConfig,
): ReduceResult {
  if (state.state === "THINKING") {
    if (!state.ackSentForTurn) {
      return stale(state, event.type, event.turnId);
    }
    const turnId = state.activeTurnId!;
    const nextReqGen = state.reqGen + 1;
    const isModelAck = state.ackSource === "model";
    const heard = isModelAck
      ? computeHeardPrefix({
          sentences: [],
          sentence1AudioMs: null,
          replyAudioMsTotal: null,
          playedMs: event.playedMs,
          ackSentForTurn: state.ackSentForTurn,
          ackSource: state.ackSource,
          modelAckText: state.modelAckText,
          ackAudioMs: state.ackAudioMs,
          ackClipBytes: config.clips.ack.bytes,
          msPerChar: config.msPerChar,
        })
      : {
          text: "",
          ackText: "",
          replyText: "",
          replyPlayedMs: 0,
          heardEstimated: false,
        };
    const preEffects: Effect[] = [
      { type: "abort_turn", turnId, reqGen: nextReqGen, clearTts: false },
      ...cancelThinkingTimers(state, turnId),
      {
        type: "commit_agent_turn",
        turnId,
        text: heard.text,
        ackText: heard.ackText,
        replyText: heard.replyText,
        playedMs: event.playedMs,
        interrupted: true,
        heardEstimated: heard.heardEstimated,
      },
      {
        type: "flush_turn_metrics",
        turnId,
        outcome: "interrupted",
        interrupted: true,
      },
      {
        type: "send_turn_metrics",
        turnId,
        outcome: "interrupted",
        interrupted: true,
      },
    ];
    const cleared: SessionContext = {
      ...endAgentAudio(clearActiveTurnFields(state), heard.text, event.at),
      reqGen: nextReqGen,
    };
    return promoteOrContinueCapture(cleared, event.at, config, preEffects);
  }

  if (state.state === "SPEAKING") {
    if (state.goodbyeTurnId !== null) {
      return ignored(state);
    }
    const turnId = state.activeTurnId!;
    const nextReqGen = state.reqGen + 1;
    const isReply = state.activeTurnKind === "reply";
    let heardText: string | null = null;
    let unfinished: UnfinishedReply | null = null;
    const preEffects: Effect[] = [
      { type: "abort_turn", turnId, reqGen: nextReqGen, clearTts: isReply },
    ];
    if (isReply) {
      preEffects.push(...cancelReplyPlaybackTimers(state, turnId));
      for (const effect of buildSpeakingInterruptEffects(state, event.playedMs, config)) {
        preEffects.push(effect);
        if (effect.type === "commit_agent_turn") {
          heardText = effect.text;
          unfinished = unfinishedReplyOf(state, effect);
        }
      }
    }
    const cleared: SessionContext = {
      ...endAgentAudio(clearActiveTurnFields(state), heardText, event.at, unfinished),
      reqGen: nextReqGen,
    };
    return promoteOrContinueCapture(cleared, event.at, config, preEffects);
  }

  return ignored(state);
}

/**
 * Row 45: the maximum of the client pause time, in ms. The client gives
 * pausedMs, so the reducer does not trust the value.
 */
export const RESUME_PAUSED_MS_MAX = 5000;

function handleResume(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "RESUME" }>,
): ReduceResult {
  if (state.state !== "THINKING" && state.state !== "SPEAKING") {
    return ignored(state);
  }
  if (state.activeTurnKind !== "reply") {
    return ignored(state);
  }
  if (state.state === "THINKING" && !state.ackSentForTurn) {
    return stale(state, event.type, event.turnId);
  }
  const pausedMs = Math.min(event.pausedMs, RESUME_PAUSED_MS_MAX);
  const effects: Effect[] = [
    {
      type: "log",
      level: "info",
      event: "false_interrupt",
      turnId: event.turnId,
      details: {
        playedMs: event.playedMs,
        pausedMs,
        pausedMsCapped: event.pausedMs > RESUME_PAUSED_MS_MAX,
      },
    },
  ];
  let nextState = state;
  if (state.state === "THINKING" && state.ackPlaying) {
    nextState = {
      ...nextState,
      ackPausedMs: Math.min(state.ackPausedMs + pausedMs, RESUME_PAUSED_MS_MAX),
    };
  }
  if (
    nextState.captureOrigin === "playback" &&
    nextState.captureTurnId !== null &&
    !nextState.speechInProgress
  ) {
    if (nextState.heldFinalText !== "") {
      effects.push({
        type: "log",
        level: "debug",
        event: "held_final_discarded",
        turnId: nextState.captureTurnId,
      });
    }
    nextState = clearCaptureFields(nextState);
  }
  return { state: nextState, effects };
}

function handleTimeout(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "TIMEOUT" }>,
  config: SessionConfig,
): ReduceResult {
  if (state.state === "IDLE") {
    return ignored(state);
  }

  switch (event.key) {
    case "stt_final": {
      if (state.state !== "LISTENING") {
        return ignored(state);
      }
      if (state.captureFinalText.trim() !== "") {
        const prefix =
          state.captureOrigin === "listening" ? state.turnUserText : "";
        const combinedCapture = joinTextParts(prefix, state.captureFinalText);
        return startTurnUnlessEcho(state, combinedCapture, event.at, config, [
          {
            type: "log",
            level: "warn",
            event: "stt_timeout",
            turnId: state.captureTurnId!,
          },
          {
            type: "persist_error",
            turnId: state.captureTurnId!,
            stage: "stt",
            code: "stt_timeout",
            message: "stt_final",
            recoverable: true,
            at: event.at,
          },
        ]);
      }
      const combined = `${state.turnUserText} ${state.lastInterimText}`.trim();
      if (state.lastInterimText.trim() !== "") {
        return startTurnUnlessEcho(state, combined, event.at, config);
      }
      if (state.turnUserText.trim() !== "") {
        return startTurn(state, state.turnUserText.trim(), event.at, config);
      }
      // [PROPOSED G32] The capture here was confirmed and is not an echo suspect (VAD_END
      // schedules stt_final only for such a capture), so it is not noise. The fallback clip
      // plays, and its active turn clears a close request.
      return gateListeningFallback(state, "stt_timeout", [
        {
          type: "persist_error",
          turnId: state.captureTurnId,
          stage: "stt",
          code: "stt_timeout",
          message: "stt_final",
          recoverable: true,
          at: event.at,
        },
      ]);
    }

    case "llm_first_token": {
      if (state.state !== "THINKING") {
        return ignored(state);
      }
      const turnId = state.activeTurnId!;
      const currentModel = config.llmModels[state.llmModelIndex]?.model ?? null;
      if (state.llmModelIndex + 1 < config.llmModels.length) {
        const nextModelIndex = state.llmModelIndex + 1;
        const nextReqGen = state.reqGen + 1;
        const cancelTts = cancelTtsFirstAudioIfLive(state, turnId);
        const updated: SessionContext = {
          ...state,
          llmModelIndex: nextModelIndex,
          llmFirstTokenLive: true,
          ttsFirstFlushAt: null,
          reqGen: nextReqGen,
        };
        const timer = scheduleTimeout(
          updated,
          "llm_first_token",
          config.llmFirstTokenMs,
          turnId,
        );
        return {
          state: timer.state,
          effects: [
            {
              type: "persist_error",
              turnId,
              stage: "llm",
              code: "llm_timeout",
              message: `[failover model=${currentModel ?? "unknown"}] llm_first_token`,
              recoverable: true,
              at: event.at,
            },
            ...cancelTts,
            {
              type: "start_llm",
              turnId,
              reqGen: nextReqGen,
              modelIndex: nextModelIndex,
            },
            timer.effect,
          ],
        };
      }
      const nextReqGen = state.reqGen + 1;
      const preEffects: Effect[] = [
        { type: "abort_turn", turnId, reqGen: nextReqGen, clearTts: false },
        ...cancelThinkingTimers(state, turnId),
        {
          type: "persist_error",
          turnId,
          stage: "llm",
          code: "llm_timeout",
          message: `[fallback model=${currentModel ?? "unknown"}] llm_first_token`,
          recoverable: true,
          at: event.at,
        },
      ];
      const cleared: SessionContext = {
        ...clearActiveTurnFields(state),
        reqGen: nextReqGen,
      };
      return enterFallbackClip(
        cleared,
        "llm_timeout",
        "llm",
        turnId,
        "fallback",
        preEffects,
      );
    }

    case "llm_budget": {
      if (state.state !== "THINKING") {
        return ignored(state);
      }
      const turnId = state.activeTurnId!;
      const currentModel = config.llmModels[state.llmModelIndex]?.model ?? null;
      const nextReqGen = state.reqGen + 1;
      const preEffects: Effect[] = [
        { type: "abort_turn", turnId, reqGen: nextReqGen, clearTts: false },
        ...cancelThinkingTimers(state, turnId),
        {
          type: "persist_error",
          turnId,
          stage: "llm",
          code: "llm_timeout",
          message: `[fallback model=${currentModel ?? "unknown"}] llm_budget`,
          recoverable: true,
          at: event.at,
        },
      ];
      const cleared: SessionContext = {
        ...clearActiveTurnFields(state),
        reqGen: nextReqGen,
      };
      return enterFallbackClip(
        cleared,
        "llm_timeout",
        "llm",
        turnId,
        "fallback",
        preEffects,
      );
    }

    case "tool": {
      if (state.state !== "THINKING") {
        return ignored(state);
      }
      const turnId = state.activeTurnId!;
      const nextReqGen = state.reqGen + 1;
      const callIds = state.pendingToolCallIds;
      const cancelTts = cancelTtsFirstAudioIfLive(state, turnId);
      let nextState: SessionContext = {
        ...state,
        pendingToolCallIds: [],
        reqGen: nextReqGen,
        llmModelIndex: 0,
        llmFirstTokenLive: true,
        ttsFirstFlushAt: null,
        toolUseRetried: false,
        llmPhaseStartedAt: event.at,
      };
      const firstTokenTimer = scheduleTimeout(
        nextState,
        "llm_first_token",
        config.llmFirstTokenMs,
        turnId,
      );
      nextState = firstTokenTimer.state;
      const budgetTimer = scheduleTimeout(
        nextState,
        "llm_budget",
        config.llmBudgetMs,
        turnId,
      );
      nextState = budgetTimer.state;
      return {
        state: nextState,
        effects: [
          ...cancelTts,
          {
            type: "fail_pending_tools",
            turnId,
            callIds,
            error: "tool_timeout",
          },
          {
            type: "log",
            level: "warn",
            event: "tool_timeout",
            turnId,
            details: { callIds },
          },
          { type: "start_llm", turnId, reqGen: nextReqGen, modelIndex: 0 },
          firstTokenTimer.effect,
          budgetTimer.effect,
        ],
      };
    }

    case "tts_first_audio": {
      if (state.state !== "THINKING") {
        return ignored(state);
      }
      const turnId = state.activeTurnId!;
      const nextReqGen = state.reqGen + 1;
      const preEffects: Effect[] = [
        { type: "abort_turn", turnId, reqGen: nextReqGen, clearTts: false },
        ...cancelThinkingTimers(state, turnId),
        {
          type: "persist_error",
          turnId,
          stage: "tts",
          code: "tts_timeout",
          message: "tts_first_audio",
          recoverable: true,
          at: event.at,
        },
      ];
      const cleared: SessionContext = {
        ...clearActiveTurnFields(state),
        reqGen: nextReqGen,
      };
      return enterFallbackClip(
        cleared,
        "tts_timeout",
        "tts",
        turnId,
        "fallback",
        preEffects,
      );
    }

    case "tts_stall": {
      if (state.state !== "SPEAKING") {
        return ignored(state);
      }
      const turnId = state.activeTurnId!;
      const nextReqGen = state.reqGen + 1;
      const isReply = state.activeTurnKind === "reply";
      const preEffects: Effect[] = [
        { type: "abort_turn", turnId, reqGen: nextReqGen, clearTts: isReply },
        {
          type: "persist_error",
          turnId: isReply ? turnId : null,
          stage: "tts",
          code: "tts_stall",
          message: "tts_stall",
          recoverable: true,
          at: event.at,
        },
      ];
      const cleared: SessionContext = {
        ...clearActiveTurnFields(state),
        reqGen: nextReqGen,
      };
      return enterFallbackClip(
        cleared,
        "tts_stall",
        "tts",
        isReply ? turnId : null,
        "fallback",
        preEffects,
      );
    }

    case "goodbye_close": {
      if (state.state !== "SPEAKING" || state.goodbyeTurnId === null) {
        return ignored(state);
      }
      const reason = state.goodbyeEndReason ?? "user_end_call";
      const effects: Effect[] = [...cancelSessionTimers(state)];
      effects.push(
        { type: "persist_session_end", reason, at: event.at },
        { type: "close_providers" },
        { type: "send_call_ended", reason },
        { type: "close_ws", code: 1000 },
      );
      return {
        state: {
          ...clearActiveTurnFields(state),
          state: "ENDED",
          goodbyeTurnId: null,
          goodbyeEndReason: null,
        },
        effects,
      };
    }

    case "close_grace": {
      // [PROPOSED G32] No user turn in the grace after the goodbye of the agent.
      if (!state.closeGracePending || state.state !== "LISTENING") {
        return stale(state, event.type);
      }
      return endCallByUser(
        { ...state, closeRequested: false, closeGracePending: false },
        event.at,
        [{ type: "log", level: "info", event: "closing_turn_end" }],
      );
    }

    case "continue_reply": {
      // [PROPOSED G37] The VAD found no speech after the INTERRUPT, so the interruption was false.
      const unfinished = state.lastAgentAudio?.unfinished;
      if (!state.continueReplyPending || unfinished === undefined) {
        return stale(state, event.type);
      }
      return startReplyContinuation({ ...state, continueReplyPending: false }, unfinished, []);
    }

    case "silence": {
      if (state.state !== "LISTENING") {
        return ignored(state);
      }
      return startGoodbyeClip(state, "silence_timeout", config);
    }

    case "max_call": {
      if (state.goodbyeTurnId !== null) {
        return {
          state,
          effects: [
            {
              type: "log",
              level: "debug",
              event: "goodbye_ignored",
              details: { eventType: "TIMEOUT", key: "max_call" },
            },
          ],
        };
      }
      if (state.state === "LISTENING") {
        const effects: Effect[] = [...cancelCaptureTimers(state)];
        // [DECIDED G6]
        if (state.captureTurnId !== null && state.turnUserText.trim() !== "") {
          effects.push({
            type: "flush_turn_metrics",
            turnId: state.captureTurnId,
            outcome: "aborted",
            interrupted: false,
          });
        }
        const cleared: SessionContext = {
          ...clearCaptureFields(state),
          turnUserText: "",
        };
        return startGoodbyeClip(cleared, "max_duration", config, effects);
      }

      if (state.state === "THINKING") {
        const turnId = state.activeTurnId!;
        const nextReqGen = state.reqGen + 1;
        const effects: Effect[] = [
          { type: "abort_turn", turnId, reqGen: nextReqGen, clearTts: false },
          ...cancelThinkingTimers(state, turnId),
        ];
        if (state.activeTurnKind === "reply") {
          effects.push({
            type: "flush_turn_metrics",
            turnId,
            outcome: "aborted",
            interrupted: false,
          });
        }
        const cleared: SessionContext = {
          ...clearActiveTurnFields(clearCaptureFields(state)),
          reqGen: nextReqGen,
        };
        return startGoodbyeClip(cleared, "max_duration", config, effects);
      }

      // SPEAKING
      const turnId = state.activeTurnId!;
      const nextReqGen = state.reqGen + 1;
      const isReply = state.activeTurnKind === "reply";
      const effects: Effect[] = [
        { type: "abort_turn", turnId, reqGen: nextReqGen, clearTts: isReply },
      ];
      if (isReply) {
        effects.push(...cancelReplyPlaybackTimers(state, turnId));
        effects.push({
          type: "flush_turn_metrics",
          turnId,
          outcome: "aborted",
          interrupted: false,
        });
      }
      const cleared: SessionContext = {
        ...clearActiveTurnFields(clearCaptureFields(state)),
        reqGen: nextReqGen,
      };
      return startGoodbyeClip(cleared, "max_duration", config, effects);
    }

    case "ack_end": {
      if (state.state !== "THINKING") {
        return ignored(state);
      }
      if (state.ackPausedMs > 0) {
        const again = scheduleTimeout(
          { ...state, ackPausedMs: 0 },
          "ack_end",
          state.ackPausedMs,
          state.activeTurnId!,
        );
        return { state: again.state, effects: [again.effect] };
      }
      let nextState: SessionContext = {
        ...state,
        ackPlaying: false,
      };
      if (
        nextState.captureOrigin === "playback" &&
        nextState.captureTurnId !== null
      ) {
        if (nextState.speechInProgress) {
          nextState = {
            ...nextState,
            echoSuspect: true,
          };
          return {
            state: nextState,
            effects: [
              {
                type: "set_echo_reference",
                turnId: nextState.captureTurnId!,
                refAt: event.at,
              },
            ],
          };
        }
        const effects: Effect[] = [];
        if (nextState.heldFinalText !== "") {
          effects.push({
            type: "log",
            level: "debug",
            event: "held_final_discarded",
            turnId: nextState.captureTurnId,
          });
        }
        return {
          state: clearCaptureFields(nextState),
          effects,
        };
      }
      return { state: nextState, effects: [] };
    }
  }
}

function handleStageError(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "STAGE_ERROR" }>,
  config: SessionConfig,
): ReduceResult {
  if (!event.recoverable) {
    const cleanup = buildEndedCleanup(state);
    const turnIdForErr = state.activeTurnId ?? state.captureTurnId;
    return {
      state: cleanup.state,
      effects: [
        ...cleanup.effects,
        {
          type: "log",
          level: "error",
          event: "stage_error",
          ...(turnIdForErr !== null ? { turnId: turnIdForErr } : {}),
          details: { stage: event.stage, code: event.code },
        },
        {
          type: "send_error",
          code: event.code,
          stage: event.stage,
          message: event.message,
          recoverable: false,
        },
        {
          type: "persist_error",
          turnId: turnIdForErr,
          stage: event.stage,
          code: event.code,
          message: event.message,
          recoverable: false,
          at: event.at,
        },
        {
          type: "persist_session_end",
          reason: "internal_error",
          at: event.at,
        },
        { type: "close_providers" },
        { type: "send_call_ended", reason: "internal_error" },
        { type: "close_ws", code: 1011 },
      ],
    };
  }

  // recoverable: true
  if (state.state === "IDLE") {
    return {
      state,
      effects: [
        {
          type: "log",
          level: "warn",
          event: "stage_error",
          details: { stage: event.stage, code: event.code },
        },
      ],
    };
  }

  if (state.goodbyeTurnId !== null) {
    return {
      state,
      effects: [
        {
          type: "log",
          level: "debug",
          event: "goodbye_ignored",
          details: { eventType: "STAGE_ERROR" },
        },
      ],
    };
  }

  // [DECIDED G10] Recoverable stage errors outside their open scope log and persist without changing state.
  if (!isStageScopeOpen(state, event.stage)) {
    const eventTurnId = "turnId" in event ? event.turnId : undefined;
    const eventReqGen = "reqGen" in event ? event.reqGen : undefined;
    const turnId =
      eventTurnId ??
      (state.state === "LISTENING" ? state.captureTurnId : state.activeTurnId);
    const reqGen = eventReqGen ?? state.reqGen;
    return {
      state,
      effects: [
        {
          type: "log",
          level: "warn",
          event: "late_stage_error",
          ...(turnId !== null ? { turnId } : {}),
          details: {
            stage: event.stage,
            code: event.code,
            turnId,
            reqGen,
          },
        },
        {
          type: "persist_error",
          turnId,
          stage: event.stage,
          code: event.code,
          message: event.message,
          recoverable: true,
          at: event.at,
        },
      ],
    };
  }

  if (state.state === "LISTENING") {
    const effects: Effect[] = [
      {
        type: "log",
        level: "warn",
        event: "stage_error",
        ...(state.captureTurnId !== null ? { turnId: state.captureTurnId } : {}),
        details: { stage: event.stage, code: event.code },
      },
      {
        type: "send_error",
        code: event.code,
        stage: event.stage,
        message: event.message,
        recoverable: true,
      },
      {
        type: "persist_error",
        turnId: state.captureTurnId,
        stage: event.stage,
        code: event.code,
        message: event.message,
        recoverable: true,
        at: event.at,
      },
    ];
    if (
      state.sttTurnOpen ||
      state.speechInProgress ||
      state.captureTurnId !== null
    ) {
      return gateListeningFallback(state, "stage_error", effects, {
        nullT0Seq: state.finalizeAt === null,
      });
    }
    return { state, effects };
  }

  if (state.state === "THINKING") {
    const turnId = state.activeTurnId!;
    const currentModel = config.llmModels[state.llmModelIndex]?.model ?? null;
    const currentReqGen = "reqGen" in event ? event.reqGen : state.reqGen;
    if (
      event.stage === "llm" &&
      event.preFirstToken &&
      state.llmModelIndex + 1 < config.llmModels.length
    ) {
      const nextModelIndex = state.llmModelIndex + 1;
      const nextReqGen = state.reqGen + 1;
      const cancelPrev = cancelTimeoutEffect(state, "llm_first_token", turnId);
      const cancelTts = cancelTtsFirstAudioIfLive(state, turnId);
      const updated: SessionContext = {
        ...state,
        llmModelIndex: nextModelIndex,
        llmFirstTokenLive: true,
        ttsFirstFlushAt: null,
        reqGen: nextReqGen,
      };
      const timer = scheduleTimeout(
        updated,
        "llm_first_token",
        config.llmFirstTokenMs,
        turnId,
      );
      return {
        state: timer.state,
        effects: [
          {
            type: "log",
            level: "warn",
            event: "stage_error",
            turnId,
            details: {
              stage: event.stage,
              code: event.code,
              model: currentModel,
              ...llmKeyAliasField(config, state.llmModelIndex),
              modelIndex: state.llmModelIndex,
              turnId,
              reqGen: currentReqGen,
              action: "failover",
            },
          },
          {
            type: "persist_error",
            turnId,
            stage: event.stage,
            code: event.code,
            message: `[failover model=${currentModel ?? "unknown"}] ${event.message}`,
            recoverable: true,
            at: event.at,
          },
          cancelPrev,
          ...cancelTts,
          {
            type: "start_llm",
            turnId,
            reqGen: nextReqGen,
            modelIndex: nextModelIndex,
          },
          timer.effect,
        ],
      };
    }

    if (
      event.stage === "llm" &&
      event.code === "llm_tool_use_failed" &&
      !state.toolUseRetried
    ) {
      const nextReqGen = state.reqGen + 1;
      const cancelPrev = cancelTimeoutEffect(state, "llm_first_token", turnId);
      const cancelTts = cancelTtsFirstAudioIfLive(state, turnId);
      const updated: SessionContext = {
        ...state,
        toolUseRetried: true,
        llmFirstTokenLive: true,
        ttsFirstFlushAt: null,
        reqGen: nextReqGen,
      };
      const timer = scheduleTimeout(
        updated,
        "llm_first_token",
        config.llmFirstTokenMs,
        turnId,
      );
      return {
        state: timer.state,
        effects: [
          {
            type: "log",
            level: "warn",
            event: "stage_error",
            turnId,
            details: {
              stage: event.stage,
              code: event.code,
              model: currentModel,
              ...llmKeyAliasField(config, state.llmModelIndex),
              modelIndex: state.llmModelIndex,
              turnId,
              reqGen: currentReqGen,
              action: "retry",
            },
          },
          {
            type: "persist_error",
            turnId,
            stage: event.stage,
            code: event.code,
            message: `[retry model=${currentModel ?? "unknown"}] ${event.message}`,
            recoverable: true,
            at: event.at,
          },
          cancelPrev,
          ...cancelTts,
          {
            type: "start_llm",
            turnId,
            reqGen: nextReqGen,
            modelIndex: state.llmModelIndex,
          },
          timer.effect,
        ],
      };
    }

    const nextReqGen = state.reqGen + 1;
    const preEffects: Effect[] = [
      { type: "abort_turn", turnId, reqGen: nextReqGen, clearTts: false },
      ...cancelThinkingTimers(state, turnId),
      {
        type: "log",
        level: "warn",
        event: "stage_error",
        turnId,
        details: {
          stage: event.stage,
          code: event.code,
          ...(event.stage === "llm"
            ? {
                model: currentModel,
                ...llmKeyAliasField(config, state.llmModelIndex),
                modelIndex: state.llmModelIndex,
                turnId,
                reqGen: currentReqGen,
                action: "fallback",
              }
            : {}),
        },
      },
      {
        type: "send_error",
        code: event.code,
        stage: event.stage,
        message: event.message,
        recoverable: true,
      },
      {
        type: "persist_error",
        turnId,
        stage: event.stage,
        code: event.code,
        message: event.message,
        recoverable: true,
        at: event.at,
      },
    ];
    const cleared: SessionContext = {
      ...clearActiveTurnFields(state),
      reqGen: nextReqGen,
    };
    return enterFallbackClip(
      cleared,
      "stage_error",
      event.stage,
      turnId,
      "failed",
      preEffects,
      { skipLog: true },
    );
  }

  // SPEAKING
  const turnId = state.activeTurnId!;
  if (state.activeTurnKind === "clip") {
    return {
      state,
      effects: [
        {
          type: "log",
          level: "warn",
          event: "stage_error",
          turnId,
          details: { stage: event.stage, code: event.code },
        },
        {
          type: "send_error",
          code: event.code,
          stage: event.stage,
          message: event.message,
          recoverable: true,
        },
        {
          type: "persist_error",
          turnId,
          stage: event.stage,
          code: event.code,
          message: event.message,
          recoverable: true,
          at: event.at,
        },
      ],
    };
  }
  const nextReqGen = state.reqGen + 1;
  const preEffects: Effect[] = [
    { type: "abort_turn", turnId, reqGen: nextReqGen, clearTts: true },
    ...cancelReplyPlaybackTimers(state, turnId),
    {
      type: "log",
      level: "warn",
      event: "stage_error",
      turnId,
      details: {
        stage: event.stage,
        code: event.code,
        ...(event.stage === "llm"
          ? {
              model: config.llmModels[state.llmModelIndex]?.model ?? null,
              ...llmKeyAliasField(config, state.llmModelIndex),
              modelIndex: state.llmModelIndex,
              turnId,
              reqGen: event.reqGen ?? state.reqGen,
              action: "fallback",
            }
          : {}),
      },
    },
    {
      type: "send_error",
      code: event.code,
      stage: event.stage,
      message: event.message,
      recoverable: true,
    },
    {
      type: "persist_error",
      turnId,
      stage: event.stage,
      code: event.code,
      message: event.message,
      recoverable: true,
      at: event.at,
    },
  ];
  const cleared: SessionContext = {
    ...clearActiveTurnFields(state),
    reqGen: nextReqGen,
  };
  return enterFallbackClip(
    cleared,
    "stage_error",
    event.stage,
    turnId,
    "failed",
    preEffects,
    { skipLog: true },
  );
}

function handleSttDrop(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "STT_DROP" }>,
): ReduceResult {
  if (state.state === "IDLE") {
    return ignored(state);
  }
  if (state.goodbyeTurnId !== null) {
    return {
      state,
      effects: [
        {
          type: "log",
          level: "debug",
          event: "goodbye_ignored",
          details: { eventType: "STT_DROP" },
        },
      ],
    };
  }
  if (state.state === "LISTENING") {
    const effects: Effect[] = [
      {
        type: "log",
        level: "warn",
        event: "stt_drop",
        ...(state.captureTurnId !== null ? { turnId: state.captureTurnId } : {}),
        details: { code: event.code },
      },
      {
        type: "send_error",
        code: event.code,
        stage: "stt",
        message: event.message,
        recoverable: true,
      },
      {
        type: "persist_error",
        turnId: state.captureTurnId,
        stage: "stt",
        code: event.code,
        message: event.message,
        recoverable: true,
        at: event.at,
      },
    ];
    if (state.sttTurnOpen || state.speechInProgress) {
      return gateListeningFallback(state, "stt_drop", effects, {
        nullT0Seq: state.finalizeAt === null,
      });
    }
    return { state, effects };
  }
  return {
    state,
    effects: [
      {
        type: "log",
        level: "warn",
        event: "stt_drop",
        details: { code: event.code },
      },
    ],
  };
}

function handleTtsDrop(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "TTS_DROP" }>,
): ReduceResult {
  if (state.state === "IDLE") {
    return ignored(state);
  }
  if (state.goodbyeTurnId !== null) {
    return {
      state,
      effects: [
        {
          type: "log",
          level: "debug",
          event: "goodbye_ignored",
          details: { eventType: "TTS_DROP" },
        },
      ],
    };
  }
  if (state.state === "LISTENING") {
    return {
      state,
      effects: [
        {
          type: "log",
          level: "warn",
          event: "tts_drop",
          details: { code: event.code },
        },
        {
          type: "persist_error",
          turnId: state.captureTurnId,
          stage: "tts",
          code: event.code,
          message: event.message,
          recoverable: true,
          at: event.at,
        },
      ],
    };
  }
  if (state.state === "THINKING") {
    const turnId = state.activeTurnId!;
    const nextReqGen = state.reqGen + 1;
    const preEffects: Effect[] = [
      { type: "abort_turn", turnId, reqGen: nextReqGen, clearTts: false },
      ...cancelThinkingTimers(state, turnId),
      {
        type: "persist_error",
        turnId,
        stage: "tts",
        code: event.code,
        message: event.message,
        recoverable: true,
        at: event.at,
      },
    ];
    const cleared: SessionContext = {
      ...clearActiveTurnFields(state),
      reqGen: nextReqGen,
    };
    return enterFallbackClip(
      cleared,
      "tts_drop",
      "tts",
      turnId,
      "failed",
      preEffects,
      { logDetails: { code: event.code } },
    );
  }
  // SPEAKING
  if (state.activeTurnKind === "clip") {
    return {
      state,
      effects: [
        {
          type: "log",
          level: "warn",
          event: "tts_drop",
          details: { code: event.code },
        },
        {
          type: "persist_error",
          turnId: state.activeTurnId!,
          stage: "tts",
          code: event.code,
          message: event.message,
          recoverable: true,
          at: event.at,
        },
      ],
    };
  }
  const turnId = state.activeTurnId!;
  const nextReqGen = state.reqGen + 1;
  const preEffects: Effect[] = [
    { type: "abort_turn", turnId, reqGen: nextReqGen, clearTts: true },
    ...cancelReplyPlaybackTimers(state, turnId),
    {
      type: "persist_error",
      turnId,
      stage: "tts",
      code: event.code,
      message: event.message,
      recoverable: true,
      at: event.at,
    },
  ];
  const cleared: SessionContext = {
    ...clearActiveTurnFields(state),
    reqGen: nextReqGen,
  };
  return enterFallbackClip(
    cleared,
    "tts_drop",
    "tts",
    turnId,
    "failed",
    preEffects,
    { logDetails: { code: event.code } },
  );
}

function handleTtsFlushWarning(state: SessionContext): ReduceResult {
  if (state.state === "IDLE") {
    return ignored(state);
  }
  return {
    state,
    effects: [{ type: "log", level: "warn", event: "tts_flush_limited" }],
  };
}

function handleEndCall(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "END_CALL" }>,
): ReduceResult {
  return endCallByUser(state, event.at);
}

/**
 * Row 42 (END_CALL) and [PROPOSED G32] TIMEOUT(close_grace): the generic ENDED cleanup
 * (abort, capture timers, aborted flush, timers), then persist and send user_end_call.
 */
function endCallByUser(
  state: SessionContext,
  at: number,
  preEffects: readonly Effect[] = [],
): ReduceResult {
  const cleanup = buildEndedCleanup(state);
  return {
    state: cleanup.state,
    effects: [
      ...preEffects,
      ...cleanup.effects,
      { type: "persist_session_end", reason: "user_end_call", at },
      { type: "close_providers" },
      { type: "send_call_ended", reason: "user_end_call" },
      { type: "close_ws", code: 1000 },
    ],
  };
}

function handleWsClose(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "WS_CLOSE" }>,
): ReduceResult {
  const cleanup = buildEndedCleanup(state);
  return {
    state: cleanup.state,
    silentEnd: true,
    effects: [
      ...cleanup.effects,
      { type: "close_providers" },
      { type: "persist_session_end", reason: "ws_drop", at: event.at },
    ],
  };
}

function applyDerivedSilence(
  prevState: SessionContext,
  event: ReducerEvent,
  result: ReduceResult,
  config: SessionConfig,
): ReduceResult {
  if (result.state.state === "ENDED") {
    return result;
  }

  const prevIdle = isListeningIdle(prevState);
  const nextIdle = isListeningIdle(result.state);

  if (!prevIdle && nextIdle) {
    const timer = scheduleTimeout(result.state, "silence", config.silenceMs);
    return {
      ...result,
      state: timer.state,
      effects: [...result.effects, timer.effect],
    };
  }

  const firedSilence = event.type === "TIMEOUT" && event.key === "silence";
  if (prevIdle && !nextIdle && !firedSilence) {
    return {
      ...result,
      effects: [...result.effects, cancelTimeoutEffect(prevState, "silence")],
    };
  }

  return result;
}

/**
 * [PROPOSED G32] The derived close-grace rule. It runs after each transition:
 * - A new active turn (a reply, a clip or a goodbye clip) or the end of the call clears closeRequested.
 * - close_grace runs only while closeRequested is true and the state is LISTENING with no capture.
 *   It starts with a new gen each time that this becomes true, for example after a capture that
 *   gave no turn.
 * - A capture cancels close_grace. closeRequested stays true.
 */
function applyCloseGrace(result: ReduceResult, config: SessionConfig): ReduceResult {
  const next = result.state;
  if (!next.closeRequested && !next.closeGracePending) {
    return result;
  }
  const requested =
    next.closeRequested && next.state !== "ENDED" && next.activeTurnId === null;
  const graceAllowed =
    requested && next.state === "LISTENING" && next.captureTurnId === null;

  if (graceAllowed) {
    if (next.closeGracePending) {
      return result;
    }
    const timer = scheduleTimeout(
      { ...next, closeGracePending: true },
      "close_grace",
      config.closeGraceMs,
    );
    return {
      state: timer.state,
      effects: [
        ...result.effects,
        { type: "log", level: "info", event: "close_grace_started" },
        timer.effect,
      ],
    };
  }

  if (!next.closeGracePending && next.closeRequested === requested) {
    return result;
  }
  const effects: Effect[] = [...result.effects];
  if (next.closeGracePending) {
    effects.push(cancelTimeoutEffect(next, "close_grace"));
    if (next.state !== "ENDED") {
      effects.push({
        type: "log",
        level: "info",
        event: "close_grace_cancelled",
        ...(next.captureTurnId !== null ? { turnId: next.captureTurnId } : {}),
      });
    }
  }
  return {
    ...result,
    state: { ...next, closeRequested: requested, closeGracePending: false },
    effects,
  };
}

/**
 * [PROPOSED G37] The derived continue-reply rule. It runs after each transition:
 * - continue_reply starts only at an INTERRUPT that leaves the rest of a reply and no open capture.
 * - A capture, a new active turn or the end of the call cancels it, and it does not start again.
 *   Thus speech of the caller always wins. If the capture gives no text, endCaptureWithoutText
 *   continues the reply.
 */
function applyContinueReply(
  event: ReducerEvent,
  result: ReduceResult,
  config: SessionConfig,
): ReduceResult {
  const next = result.state;
  const isWaiting = next.state === "LISTENING" && next.captureTurnId === null;
  if (next.continueReplyPending) {
    return isWaiting
      ? result
      : {
          ...result,
          state: { ...next, continueReplyPending: false },
          effects: [...result.effects, cancelTimeoutEffect(next, "continue_reply")],
        };
  }
  if (event.type !== "INTERRUPT" || !isWaiting || next.lastAgentAudio?.unfinished === undefined) {
    return result;
  }
  const timer = scheduleTimeout(
    { ...next, continueReplyPending: true },
    "continue_reply",
    config.continueReplyMs,
  );
  return { ...result, state: timer.state, effects: [...result.effects, timer.effect] };
}

function reduceCore(
  state: SessionContext,
  event: ReducerEvent,
  config: SessionConfig,
): ReduceResult {

  switch (event.type) {
    case "SESSION_START":
      return handleSessionStart(state, event);
    case "PREWARM_DONE":
      return handlePrewarmDone(state, config);
    case "PREWARM_FAILED":
      return handlePrewarmFailed(state, event);
    case "MIC_FRAME":
      return handleMicFrame(state, event, config);
    case "VAD_SPEECH_CONFIRM":
      return handleVadSpeechConfirm(state, event);
    case "VOICED_AFTER_REF":
      return handleVoicedAfterRef(state);
    case "VAD_END":
      return handleVadEnd(state, event, config);
    case "STT_PARTIAL":
      return handleSttPartial(state, event);
    case "STT_FINAL":
      return handleSttFinal(state, event, config);
    case "LLM_FIRST_TOKEN":
      return handleLlmFirstToken(state);
    case "AGENT_SENTENCE":
      return handleAgentSentence(state, event);
    case "LLM_TOOL_CALL":
      return handleLlmToolCall(state, event, config);
    case "TOOL_RESULT":
      return handleToolResult(state, event, config);
    case "TTS_FIRST_FLUSH":
      return handleTtsFirstFlush(state, event, config);
    case "TTS_FLUSHED":
      return handleTtsFlushed(state, event, config);
    case "LLM_DONE":
      return handleLlmDone(state, event);
    case "FIRST_AUDIO":
      return handleFirstAudio(state, event, config);
    case "TTS_AUDIO_CHUNK":
      return handleTtsAudioChunk(state, event, config);
    case "TTS_DONE":
      return handleTtsDone(state, event);
    case "PLAYBACK_DONE":
      return handlePlaybackDone(state, event, config);
    case "INTERRUPT":
      return handleInterrupt(state, event, config);
    case "RESUME":
      return handleResume(state, event);
    case "TIMEOUT":
      return handleTimeout(state, event, config);
    case "STAGE_ERROR":
      return handleStageError(state, event, config);
    case "STT_DROP":
      return handleSttDrop(state, event);
    case "TTS_DROP":
      return handleTtsDrop(state, event);
    case "TTS_FLUSH_WARNING":
      return handleTtsFlushWarning(state);
    case "END_CALL":
      return handleEndCall(state, event);
    case "WS_CLOSE":
      return handleWsClose(state, event);
  }
}

/**
 * Pure session state reducer implementing DESIGN.md §3.3.
 */
export function reduce(
  state: SessionContext,
  event: ReducerEvent,
  config: SessionConfig,
): ReduceResult {
  if (state.state === "ENDED") {
    return ignored(state);
  }

  const guardResult = checkScopeGuard(state, event);
  if (guardResult !== null) {
    return guardResult;
  }

  const result = reduceCore(state, event, config);
  return applyContinueReply(
    event,
    applyCloseGrace(applyDerivedSilence(state, event, result, config), config),
    config,
  );
}
