import {
  cancelThinkingTimers,
  cancelTimeoutEffect,
  clearActiveTurnFields,
  clearCaptureFields,
  ignored,
  isListeningIdle,
  stale,
  startTurn,
} from "./reducer-helpers.js";
import type {
  Effect,
  ReduceResult,
  ReducerEvent,
  SessionConfig,
  SessionContext,
  TimeoutKey,
} from "./types.js";

const TURN_TIMER_KEYS: ReadonlySet<TimeoutKey> = new Set([
  "llm_first_token",
  "llm_budget",
  "tool",
  "tts_first_audio",
  "tts_stall",
  "ack_end",
]);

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
      // Session-scoped timer: silence, max_call, goodbye_close
      if (event.gen !== state.timerGen[event.key]) {
        return stale(state, event.type);
      }
      return null;
    }

    case "STAGE_ERROR": {
      if (event.turnId !== undefined) {
        const matchesTurn =
          event.turnId === state.activeTurnId ||
          event.turnId === state.captureTurnId;
        if (!matchesTurn) {
          return stale(state, event.type, event.turnId);
        }
      }
      if (event.reqGen !== undefined && event.reqGen !== state.reqGen) {
        return stale(state, event.type, event.turnId);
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
  const silenceGen = state.timerGen.silence + 1;
  const maxCallGen = state.timerGen.max_call + 1;
  return {
    state: {
      ...state,
      state: "LISTENING",
      prewarming: false,
      timerGen: {
        ...state.timerGen,
        silence: silenceGen,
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
        key: "silence",
        delayMs: config.silenceMs,
        gen: silenceGen,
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
    const effects: Effect[] = [];
    let nextReqGen = state.reqGen;

    if (state.state === "THINKING" && state.activeTurnId !== null) {
      nextReqGen += 1;
      effects.push({
        type: "abort_turn",
        turnId: state.activeTurnId,
        reqGen: nextReqGen,
        clearTts: false,
      });
      effects.push(...cancelThinkingTimers(state, state.activeTurnId));
      if (state.activeTurnKind === "reply") {
        effects.push({
          type: "flush_turn_metrics",
          turnId: state.activeTurnId,
          outcome: "aborted",
          interrupted: false,
        });
      }
    } else if (state.state === "SPEAKING" && state.activeTurnId !== null) {
      nextReqGen += 1;
      const isReply = state.activeTurnKind === "reply";
      effects.push({
        type: "abort_turn",
        turnId: state.activeTurnId,
        reqGen: nextReqGen,
        clearTts: isReply,
      });
      if (isReply) {
        effects.push(
          cancelTimeoutEffect(state, "tts_stall", state.activeTurnId),
        );
        effects.push({
          type: "flush_turn_metrics",
          turnId: state.activeTurnId,
          outcome: "aborted",
          interrupted: false,
        });
      } else if (state.goodbyeTurnId !== null) {
        effects.push(cancelTimeoutEffect(state, "goodbye_close"));
      }
    } else if (state.state === "LISTENING") {
      if (isListeningIdle(state)) {
        effects.push(cancelTimeoutEffect(state, "silence"));
      }
      if (
        state.captureTurnId !== null &&
        state.finalizeAt !== null &&
        !state.speechInProgress
      ) {
        effects.push(
          cancelTimeoutEffect(state, "stt_final", state.captureTurnId),
        );
      }
      if (state.captureTurnId !== null && state.turnUserText.trim() !== "") {
        effects.push({
          type: "flush_turn_metrics",
          turnId: state.captureTurnId,
          outcome: "aborted",
          interrupted: false,
        });
      }
    }

    if (state.goodbyeTurnId === null) {
      effects.push(cancelTimeoutEffect(state, "max_call"));
    }

    effects.push(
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
    );

    const cleared = clearActiveTurnFields(clearCaptureFields(state));
    return {
      state: {
        ...cleared,
        state: "ENDED",
        reqGen: nextReqGen,
        goodbyeTurnId: null,
        goodbyeEndReason: null,
      },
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

function handleVadSpeechConfirm(state: SessionContext): ReduceResult {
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
  const wasIdle = isListeningIdle(state);
  const hadSttFinalTimer =
    state.captureTurnId !== null &&
    state.finalizeAt !== null &&
    !state.speechInProgress;
  let captureTurnId = state.captureTurnId;
  let nextTurnId = state.nextTurnId;
  let captureOrigin = state.captureOrigin;

  if (captureTurnId === null) {
    captureTurnId = nextTurnId;
    nextTurnId += 1;
    captureOrigin = "listening";
  }

  const effects: Effect[] = [];
  if (wasIdle) {
    effects.push(cancelTimeoutEffect(state, "silence"));
  }
  if (hadSttFinalTimer) {
    effects.push(cancelTimeoutEffect(state, "stt_final", captureTurnId));
  }
  effects.push({ type: "burst_stt_preroll", turnId: captureTurnId });

  return {
    state: {
      ...state,
      captureTurnId,
      captureOrigin,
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

  if (state.state === "LISTENING") {
    if (state.echoSuspect) {
      const silenceGen = state.timerGen.silence + 1;
      const cleared = clearCaptureFields(state);
      return {
        state: {
          ...cleared,
          timerGen: {
            ...cleared.timerGen,
            silence: silenceGen,
          },
        },
        effects: [
          { type: "stt_finalize", turnId: captureTurnId },
          {
            type: "log",
            level: "debug",
            event: "echo_discarded",
            turnId: captureTurnId,
            details: {
              voicedAfterMs: event.voicedAfterMs ?? null,
            },
          },
          {
            type: "schedule_timeout",
            key: "silence",
            delayMs: config.silenceMs,
            gen: silenceGen,
          },
        ],
      };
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
      effects: [{ type: "stt_finalize", turnId: captureTurnId }],
    };
  }

  // SPEAKING
  const effects: Effect[] = [];
  if (state.sttTurnOpen) {
    effects.push({ type: "stt_finalize", turnId: captureTurnId });
  }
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

function handleSttFinal(
  state: SessionContext,
  event: Extract<ReducerEvent, { readonly type: "STT_FINAL" }>,
  config: SessionConfig,
): ReduceResult {
  if (state.state === "IDLE") {
    return ignored(state);
  }

  if (state.state === "LISTENING") {
    const preEffects: Effect[] = [];
    if (state.finalizeAt !== null && !state.speechInProgress) {
      preEffects.push(
        cancelTimeoutEffect(state, "stt_final", state.captureTurnId!),
      );
    }

    // [DECIDED G2] combined applies only to listening-origin captures.
    const judged =
      state.captureOrigin === "listening"
        ? `${state.turnUserText} ${event.text}`.trim()
        : event.text.trim();

    if (judged === "") {
      let nextState: SessionContext = {
        ...state,
        captureTurnId: null,
        captureOrigin: null,
        finalizeAt: null,
        turnUserText: "",
        heldFinalText: "",
        lastInterimText: "",
        bufferedPartials: [],
        sttTurnOpen: false,
        echoSuspect: false,
      };
      const effects = [...preEffects];
      if (!nextState.speechInProgress) {
        const silenceGen = nextState.timerGen.silence + 1;
        nextState = {
          ...nextState,
          timerGen: {
            ...nextState.timerGen,
            silence: silenceGen,
          },
        };
        effects.push({
          type: "schedule_timeout",
          key: "silence",
          delayMs: config.silenceMs,
          gen: silenceGen,
        });
      }
      return { state: nextState, effects };
    }

    return startTurn(state, judged, event.at, config, preEffects);
  }

  if (state.state === "THINKING" && state.captureOrigin !== "playback") {
    return ignored(state);
  }

  // THINKING (playback-origin) and SPEAKING: [DECIDED G2] judged on text.trim()
  if (event.text.trim() === "") {
    return {
      state: {
        ...state,
        captureTurnId: null,
        captureOrigin: null,
        finalizeAt: null,
        heldFinalText: "",
        lastInterimText: "",
        bufferedPartials: [],
        sttTurnOpen: false,
      },
      effects: [],
    };
  }

  return {
    state: {
      ...state,
      heldFinalText: event.text,
      sttTurnOpen: false,
    },
    effects: [],
  };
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
      return handleVadSpeechConfirm(state);
    case "VOICED_AFTER_REF":
      return handleVoicedAfterRef(state);
    case "VAD_END":
      return handleVadEnd(state, event, config);
    case "STT_PARTIAL":
      return handleSttPartial(state, event);
    case "STT_FINAL":
      return handleSttFinal(state, event, config);
    default:
      return ignored(state);
  }
}
