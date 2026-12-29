import { endsWithGoodbye, isGoodbyeOnly } from "../pipeline/closing-turn.js";
import {
  canBeEchoOfWord,
  isEchoText,
  isInEchoWindow,
  textAfterEcho,
} from "../pipeline/echo-text.js";
import { computeHeardPrefix } from "./heard.js";
import type {
  AgentAudioText,
  ContinuedReply,
  Effect,
  EndReason,
  FallbackCause,
  FallbackDeferredSource,
  PipelineStage,
  ReduceResult,
  SessionConfig,
  SessionContext,
  TimeoutKey,
  UnfinishedReply,
} from "./types.js";

export const THINKING_TURN_TIMER_KEYS: readonly TimeoutKey[] = [
  "llm_first_token",
  "llm_budget",
  "tool",
  "tts_first_audio",
  "ack_end",
];

export function ignored(state: SessionContext): ReduceResult {
  return { state, effects: [] };
}

export function stale(
  state: SessionContext,
  eventType: string,
  turnId?: number,
): ReduceResult {
  return {
    state,
    effects: [
      {
        type: "log",
        level: "debug",
        event: "stale_event",
        details: {
          eventType,
          ...(turnId !== undefined ? { receivedTurnId: turnId } : {}),
        },
      },
    ],
  };
}

export function isListeningIdle(state: SessionContext): boolean {
  return (
    state.state === "LISTENING" &&
    state.captureTurnId === null &&
    !state.speechInProgress &&
    !state.fallbackPending &&
    state.goodbyeTurnId === null
  );
}

export function scheduleTimeout(
  state: SessionContext,
  key: TimeoutKey,
  delayMs: number,
  turnId?: number,
): { readonly state: SessionContext; readonly effect: Effect } {
  const nextGen = state.timerGen[key] + 1;
  return {
    state: {
      ...state,
      timerGen: {
        ...state.timerGen,
        [key]: nextGen,
      },
    },
    effect: {
      type: "schedule_timeout",
      key,
      delayMs,
      gen: nextGen,
      ...(turnId !== undefined ? { turnId } : {}),
    },
  };
}

export function cancelTimeoutEffect(
  state: SessionContext,
  key: TimeoutKey,
  turnId?: number,
): Effect {
  return {
    type: "cancel_timeout",
    key,
    gen: state.timerGen[key],
    ...(turnId !== undefined ? { turnId } : {}),
  };
}

export function isCaptureSttFinalOpen(state: SessionContext): boolean {
  return (
    state.state === "LISTENING" &&
    state.captureTurnId !== null &&
    !state.speechInProgress &&
    state.finalizeAt !== null
  );
}

export function isRequestScopeOpen(state: SessionContext): boolean {
  return (
    state.state === "THINKING" &&
    state.activeTurnKind === "reply" &&
    state.pendingToolCallIds.length === 0
  );
}

export function isToolScopeOpen(state: SessionContext): boolean {
  return (
    state.state === "THINKING" &&
    state.activeTurnKind === "reply" &&
    state.pendingToolCallIds.length > 0
  );
}

export function isThinkingScopeOpen(state: SessionContext): boolean {
  return state.state === "THINKING" && state.activeTurnKind === "reply";
}

export function isReplyPlaybackOpen(state: SessionContext): boolean {
  return (
    state.state === "SPEAKING" &&
    state.activeTurnKind === "reply" &&
    state.replyAudioMsTotal === null
  );
}

export function isGoodbyeScopeOpen(state: SessionContext): boolean {
  return state.state === "SPEAKING" && state.goodbyeTurnId !== null;
}

export function isSessionScopeOpen(state: SessionContext): boolean {
  return (
    state.state !== "IDLE" &&
    state.state !== "ENDED" &&
    state.goodbyeEndReason !== "max_duration"
  );
}

/**
 * Checks whether a recoverable STAGE_ERROR for `stage` is inside an open scope ([DECIDED G10]).
 */
export function isStageScopeOpen(
  state: SessionContext,
  stage: PipelineStage,
): boolean {
  switch (stage) {
    case "stt":
      return state.captureTurnId !== null || state.sttTurnOpen;
    case "llm":
      return isRequestScopeOpen(state);
    case "tool":
      return isToolScopeOpen(state);
    case "tts":
      return (
        (state.state === "THINKING" &&
          state.activeTurnKind === "reply" &&
          state.ttsFirstFlushAt !== null) ||
        isReplyPlaybackOpen(state)
      );
    case "vad":
    case "protocol":
    case "ws":
    case "session":
      return state.state !== "IDLE" && state.state !== "ENDED";
  }
}

export function cancelCaptureTimers(state: SessionContext): readonly Effect[] {
  return isCaptureSttFinalOpen(state)
    ? [cancelTimeoutEffect(state, "stt_final", state.captureTurnId!)]
    : [];
}

export function cancelRequestTimers(
  state: SessionContext,
  turnId: number,
): readonly Effect[] {
  return [
    cancelTimeoutEffect(state, "llm_first_token", turnId),
    cancelTimeoutEffect(state, "llm_budget", turnId),
  ];
}

export function cancelToolTimers(
  state: SessionContext,
  turnId: number,
): readonly Effect[] {
  return [cancelTimeoutEffect(state, "tool", turnId)];
}

export function cancelThinkingTimers(
  state: SessionContext,
  turnId: number,
): readonly Effect[] {
  return THINKING_TURN_TIMER_KEYS.map((key) =>
    cancelTimeoutEffect(state, key, turnId),
  );
}

export function cancelReplyPlaybackTimers(
  state: SessionContext,
  turnId: number,
): readonly Effect[] {
  return [cancelTimeoutEffect(state, "tts_stall", turnId)];
}

export function cancelGoodbyeTimers(state: SessionContext): readonly Effect[] {
  return [cancelTimeoutEffect(state, "goodbye_close")];
}

export function cancelSessionTimers(state: SessionContext): readonly Effect[] {
  return isSessionScopeOpen(state)
    ? [cancelTimeoutEffect(state, "max_call")]
    : [];
}

export function joinTextParts(...parts: readonly string[]): string {
  return parts
    .map((p) => p.trim())
    .filter((p) => p !== "")
    .join(" ");
}

export function clearCaptureFields(state: SessionContext): SessionContext {
  return {
    ...state,
    captureTurnId: null,
    captureOrigin: null,
    finalizeAt: null,
    captureFinalText: "",
    heldFinalText: "",
    lastInterimText: "",
    bufferedPartials: [],
    speechInProgress: false,
    sttTurnOpen: false,
    echoSuspect: false,
    fallbackPending: false,
    fallbackDeferredSource: null,
  };
}

export function clearActiveTurnFields(state: SessionContext): SessionContext {
  return {
    ...state,
    activeTurnId: null,
    activeTurnKind: null,
    turnUserText: "",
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
    speakableChars: 0,
    sentences: [],
    sentence1AudioMs: null,
    replyAudioMsTotal: null,
    continues: null,
    closeAfterPlayback: false,
  };
}

/** [PROPOSED G32] The facts about the source of the text of a new turn. */
export interface StartTurnOptions {
  /**
   * True only when the text comes from real STT finals of a listening capture, with no text
   * that an aborted turn carried (row 13). Each other caller leaves it out, so it is false.
   */
  readonly closeEligible?: boolean;
  /** True when the text guard removed the echo of the agent from the text. */
  readonly hasEchoRemoved?: boolean;
}

/** The words of the goodbye clip. */
export const GOODBYE_CLIP_TEXT = "Goodbye.";

/**
 * Answers a goodbye-only user turn with the pre-rendered goodbye clip ([PROPOSED G30]).
 * No LLM request is sent. The clip is a normal clip turn: there is no goodbyeTurnId
 * and no goodbye_close timer, so the server accepts an INTERRUPT of it. Only a client that
 * sends INTERRUPT for a clip can interrupt it. The web client does not: it arms barge-in only
 * for audio of kind ack or reply ([DECIDED I1, I5, I6, I7]). [PROPOSED G32]:
 * closeAfterPlayback is true only for a close-eligible text (StartTurnOptions).
 */
export function startGoodbyeReply(
  state: SessionContext,
  text: string,
  preEffects: readonly Effect[] = [],
  options: StartTurnOptions = {},
): ReduceResult {
  const turnId = state.captureTurnId!;
  const clipTurnId = state.nextTurnId;
  const nextState: SessionContext = {
    ...clearActiveTurnFields(state),
    state: "SPEAKING",
    activeTurnId: clipTurnId,
    activeTurnKind: "clip",
    nextTurnId: clipTurnId + 1,
    captureTurnId: null,
    captureOrigin: null,
    finalizeAt: null,
    turnUserText: "",
    captureFinalText: "",
    heldFinalText: "",
    lastInterimText: "",
    bufferedPartials: [],
    sttTurnOpen: false,
    echoSuspect: false,
    fallbackPending: false,
    fallbackDeferredSource: null,
    goodbyeTurnId: null,
    goodbyeEndReason: null,
    closeAfterPlayback: options.closeEligible === true,
    lastAgentAudio: { text: GOODBYE_CLIP_TEXT, endedAt: null },
  };

  return {
    state: nextState,
    effects: [
      ...preEffects,
      { type: "send_transcript_final", turnId, text },
      { type: "upsert_user_turn", turnId, text },
      { type: "log", level: "info", event: "goodbye_reply", turnId },
      { type: "flush_turn_metrics", turnId, outcome: "ok", interrupted: false },
      { type: "store_clip_turn", turnId: clipTurnId, clip: "goodbye" },
      { type: "send_audio_start", turnId: clipTurnId, kind: "clip" },
      { type: "send_clip", turnId: clipTurnId, clip: "goodbye" },
      { type: "send_agent_audio_end", turnId: clipTurnId },
    ],
  };
}

/** The last agent audio with no rest of an interrupted reply ([PROPOSED G37]). */
function withoutUnfinished(audio: AgentAudioText | null): AgentAudioText | null {
  return audio === null ? null : { text: audio.text, endedAt: audio.endedAt };
}

/**
 * Promotes an open capture into a THINKING reply turn ([DECIDED R12, N3, N4]).
 * Shared by Row 13 (STT_FINAL), Row 27 (INTERRUPT with heldFinalText), and Row 28.
 * A goodbye-only text ([PROPOSED G30]) gets the goodbye clip with no LLM request.
 * [PROPOSED G32] closeAfterPlayback is true only for a close-eligible text that ends with a goodbye.
 */
export function startTurn(
  state: SessionContext,
  text: string,
  at: number,
  config: SessionConfig,
  preEffects: readonly Effect[] = [],
  options: StartTurnOptions = {},
): ReduceResult {
  const closeEligible = options.closeEligible === true;
  if (isGoodbyeOnly(text)) {
    return startGoodbyeReply(state, text, preEffects, { closeEligible });
  }
  const turnId = state.captureTurnId!;
  const nextReqGen = state.reqGen + 1;

  let nextState: SessionContext = {
    ...state,
    state: "THINKING",
    activeTurnId: turnId,
    activeTurnKind: "reply",
    captureTurnId: null,
    captureOrigin: null,
    finalizeAt: null,
    turnUserText: text,
    turnMayBeEcho: options.hasEchoRemoved === true || mayBeEcho(state, text),
    captureFinalText: "",
    heldFinalText: "",
    lastInterimText: "",
    bufferedPartials: [],
    sttTurnOpen: false,
    echoSuspect: false,
    fallbackPending: false,
    fallbackDeferredSource: null,
    reqGen: nextReqGen,
    llmModelIndex: 0,
    llmPhaseStartedAt: at,
    llmFirstTokenLive: true,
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
    speakableChars: 0,
    sentences: [],
    sentence1AudioMs: null,
    replyAudioMsTotal: null,
    continues: null,
    lastAgentAudio: withoutUnfinished(state.lastAgentAudio),
    closeAfterPlayback: closeEligible && endsWithGoodbye(text),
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
      ...preEffects,
      { type: "send_transcript_final", turnId, text },
      { type: "upsert_user_turn", turnId, text },
      { type: "create_turn_abort", turnId, reqGen: nextReqGen },
      { type: "start_llm", turnId, reqGen: nextReqGen, modelIndex: 0 },
      firstTokenTimer.effect,
      budgetTimer.effect,
    ],
  };
}

/**
 * Sets the end of the agent audio. `replyText` is the heard text of a reply, or null for a clip.
 * `unfinished` is the rest of a reply that an INTERRUPT stopped (unfinishedReplyOf).
 */
export function endAgentAudio(
  state: SessionContext,
  replyText: string | null,
  at: number,
  unfinished: UnfinishedReply | null = null,
): SessionContext {
  let audio = state.lastAgentAudio;
  if (replyText !== null) {
    audio = { text: replyText, endedAt: at, ...(unfinished !== null ? { unfinished } : {}) };
  } else if (audio !== null) {
    audio = { ...audio, endedAt: at };
  }
  return { ...state, lastAgentAudio: audio };
}

/** True when the speech of the open capture started in the last agent audio or directly after it. */
function isCaptureAtAgentAudio(state: SessionContext): boolean {
  const endedAt = state.lastAgentAudio?.endedAt ?? null;
  if (endedAt === null) {
    return false;
  }
  return (
    state.captureOrigin === "playback" ||
    (state.turnUserText === "" &&
      state.captureStartedAt !== null &&
      isInEchoWindow(state.captureStartedAt, endedAt))
  );
}

/**
 * True when the text of the open capture can have words of the agent: the speech started during the
 * agent audio, or at a time at which the echo of its first word can come. A text that an aborted
 * turn carried keeps its value.
 */
function mayBeEcho(state: SessionContext, text: string): boolean {
  if (state.captureOrigin === "playback") {
    return true;
  }
  if (state.turnUserText !== "") {
    return state.turnMayBeEcho;
  }
  const audio = state.lastAgentAudio;
  return (
    audio !== null &&
    audio.endedAt !== null &&
    state.captureStartedAt !== null &&
    canBeEchoOfWord(text, audio.text, state.captureStartedAt - audio.endedAt)
  );
}

/** True when the text of the open capture is the echo of the last agent audio. */
function isAgentEcho(state: SessionContext, text: string): boolean {
  const audio = state.lastAgentAudio;
  if (audio === null || !isCaptureAtAgentAudio(state)) {
    return false;
  }
  // If the goodbye of the agent did not end the call, a second goodbye of the caller must end it (G32).
  if (isGoodbyeOnly(text) && state.captureOrigin === "listening" && !state.closeRequested) {
    return false;
  }
  return isEchoText(text, audio.text);
}

/** The words of the caller in a final that starts with the echo of the last agent audio, or null. */
function callerTextAfterEcho(state: SessionContext, text: string): string | null {
  const audio = state.lastAgentAudio;
  return audio !== null && isCaptureAtAgentAudio(state) ? textAfterEcho(text, audio.text) : null;
}

/**
 * The rest of the active reply at an INTERRUPT ([PROPOSED G37]): from the first sentence that the
 * caller did not hear in full. Null if the LLM text is not complete, if the caller heard each
 * sentence, or if the reply is itself a continuation (a reply continues a maximum of 1 time).
 */
export function unfinishedReplyOf(
  state: SessionContext,
  heard: { readonly ackText: string; readonly replyText: string },
): UnfinishedReply | null {
  if (state.speakableChars === 0 || state.continues !== null) {
    return null;
  }
  const texts = state.sentences.map((sentence) => sentence.text);
  const firstUnheard = texts.findIndex((_text, idx) => {
    const spoken = texts.slice(0, idx + 1).join(" ");
    return heard.replyText !== spoken && !heard.replyText.startsWith(`${spoken} `);
  });
  if (firstUnheard === -1) {
    return null;
  }
  const isAckHeard = heard.ackText === state.modelAckText;
  return {
    turnId: state.activeTurnId!,
    heardText: joinTextParts(isAckHeard ? heard.ackText : "", ...texts.slice(0, firstUnheard)),
    sentences: texts.slice(firstUnheard),
  };
}

/**
 * Ends an open capture that gave no user text. If the capture belongs to an INTERRUPT of a reply,
 * the interruption was false, and a new turn says the rest of the reply.
 */
export function endCaptureWithoutText(
  state: SessionContext,
  effects: readonly Effect[],
): ReduceResult {
  const unfinished = state.lastAgentAudio?.unfinished;
  const listening: SessionContext = {
    ...clearCaptureFields(state),
    state: "LISTENING",
    turnUserText: "",
  };
  return unfinished !== undefined && isCaptureAtAgentAudio(state)
    ? startReplyContinuation(listening, unfinished, effects)
    : { state: listening, effects };
}

/** Starts the turn that says the rest of a reply, with no LLM request and no user text ([PROPOSED G37]). */
export function startReplyContinuation(
  state: SessionContext,
  unfinished: UnfinishedReply,
  effects: readonly Effect[],
): ReduceResult {
  const turnId = state.nextTurnId;
  const reqGen = state.reqGen + 1;
  return {
    state: {
      ...clearActiveTurnFields(state),
      state: "THINKING",
      activeTurnId: turnId,
      activeTurnKind: "reply",
      nextTurnId: turnId + 1,
      reqGen,
      speakableChars: unfinished.sentences.join(" ").length,
      continues: { turnId: unfinished.turnId, heardText: unfinished.heardText },
      lastAgentAudio: null,
    },
    effects: [
      ...effects,
      {
        type: "log",
        level: "info",
        event: "reply_continued",
        turnId,
        details: { continuesTurnId: unfinished.turnId, sentences: unfinished.sentences.length },
      },
      { type: "create_turn_abort", turnId, reqGen },
      {
        type: "queue_reply_sentences",
        turnId,
        reqGen,
        continuesTurnId: unfinished.turnId,
        sentences: unfinished.sentences,
      },
      { type: "stream_llm_tokens", turnId, reqGen },
      { type: "flush_chunker", turnId, reqGen },
    ],
  };
}

/** The `continues` field of commit_agent_turn for the active turn. */
export function continuesField(state: SessionContext): { readonly continues?: ContinuedReply } {
  return state.continues === null ? {} : { continues: state.continues };
}

/**
 * startTurn for a text of the STT. The echo of the agent gives no user turn: the client removes
 * its partial text, and the capture ends as a capture with no text (endCaptureWithoutText).
 * If the caller spoke after the echo, the turn has only the words of the caller.
 */
export function startTurnUnlessEcho(
  state: SessionContext,
  text: string,
  at: number,
  config: SessionConfig,
  preEffects: readonly Effect[] = [],
  options: StartTurnOptions = {},
): ReduceResult {
  const turnId = state.captureTurnId!;
  const callerText = isAgentEcho(state, text) ? "" : callerTextAfterEcho(state, text);
  if (callerText === null) {
    return startTurn(state, text, at, config, preEffects, options);
  }
  if (callerText !== "") {
    return startTurn(
      state,
      callerText,
      at,
      config,
      [...preEffects, { type: "log", level: "info", event: "echo_text_removed", turnId }],
      // [PROPOSED G32] A text with an echo is no clear proof of the end of the call.
      { closeEligible: false, hasEchoRemoved: true },
    );
  }
  return endCaptureWithoutText(state, [
    ...preEffects,
    { type: "send_transcript_partial", turnId, text: "" },
    { type: "log", level: "info", event: "echo_text_discarded", turnId },
  ]);
}

/**
 * Gives the cause of a fallback clip from the stage of the error.
 * A failure of the LLM, tool or TTS stage comes after the caller was heard,
 * so it gives "agent_error". Each other stage gives "not_heard".
 */
export function fallbackCauseForStage(stage: PipelineStage): FallbackCause {
  switch (stage) {
    case "llm":
    case "tool":
    case "tts":
      return "agent_error";
    default:
      return "not_heard";
  }
}

/**
 * Enters a fallback clip turn in SPEAKING ([DECIDED R6, R8, N1, N2]).
 * The stage of the error gives the cause of the clip (fallbackCauseForStage).
 */
export function enterFallbackClip(
  state: SessionContext,
  logEvent: string,
  errorStage: PipelineStage,
  failedTurnId: number | null,
  outcome: "fallback" | "failed",
  preEffects: readonly Effect[] = [],
  opts: {
    readonly nullT0Seq?: boolean;
    readonly logDetails?: Readonly<Record<string, unknown>>;
    readonly skipLog?: boolean;
  } = {},
): ReduceResult {
  const clipTurnId = state.nextTurnId;
  const fallbackCause = fallbackCauseForStage(errorStage);
  const nextState: SessionContext = {
    ...state,
    state: "SPEAKING",
    activeTurnId: clipTurnId,
    activeTurnKind: "clip",
    nextTurnId: clipTurnId + 1,
    // [PROPOSED G32] The fallback clip asks the user to repeat, so it never ends the call,
    // and its active turn clears a close request.
    closeAfterPlayback: false,
    lastAgentAudio: null,
  };

  const effects: Effect[] = [...preEffects];
  if (!opts.skipLog) {
    effects.push({
      type: "log",
      level: "warn",
      event: logEvent,
      ...(failedTurnId !== null ? { turnId: failedTurnId } : {}),
      ...(opts.logDetails !== undefined ? { details: opts.logDetails } : {}),
    });
  }

  if (failedTurnId !== null) {
    effects.push({
      type: "flush_turn_metrics",
      turnId: failedTurnId,
      outcome,
      interrupted: false,
      ...(opts.nullT0Seq ? { nullT0Seq: true } : {}),
    });
  }

  effects.push(
    {
      type: "store_clip_turn",
      turnId: clipTurnId,
      clip: "fallback",
      fallbackCause,
    },
    { type: "send_audio_start", turnId: clipTurnId, kind: "clip" },
    { type: "send_clip", turnId: clipTurnId, clip: "fallback", fallbackCause },
    { type: "send_agent_audio_end", turnId: clipTurnId },
  );

  return { state: nextState, effects };
}

/**
 * Shared N8 turn/capture abort + timer cancellation for any transition into ENDED.
 */
export function buildEndedCleanup(state: SessionContext): {
  readonly state: SessionContext;
  readonly effects: readonly Effect[];
} {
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
      effects.push(...cancelReplyPlaybackTimers(state, state.activeTurnId));
      effects.push({
        type: "flush_turn_metrics",
        turnId: state.activeTurnId,
        outcome: "aborted",
        interrupted: false,
      });
    } else if (state.goodbyeTurnId !== null) {
      effects.push(...cancelGoodbyeTimers(state));
    }
  } else if (state.state === "LISTENING") {
    if (isListeningIdle(state)) {
      effects.push(cancelTimeoutEffect(state, "silence"));
    }
    effects.push(...cancelCaptureTimers(state));
    if (state.captureTurnId !== null && state.turnUserText.trim() !== "") {
      effects.push({
        type: "flush_turn_metrics",
        turnId: state.captureTurnId,
        outcome: "aborted",
        interrupted: false,
      });
    }
  }

  effects.push(...cancelSessionTimers(state));
  if (state.closeGracePending) {
    effects.push(cancelTimeoutEffect(state, "close_grace"));
  }
  if (state.continueReplyPending) {
    effects.push(cancelTimeoutEffect(state, "continue_reply"));
  }

  const cleared = clearActiveTurnFields(clearCaptureFields(state));
  return {
    state: {
      ...cleared,
      state: "ENDED",
      prewarming: false,
      reqGen: nextReqGen,
      goodbyeTurnId: null,
      goodbyeEndReason: null,
      closeRequested: false,
      closeGracePending: false,
      continueReplyPending: false,
    },
    effects,
  };
}

export function gateListeningFallback(
  state: SessionContext,
  source: FallbackDeferredSource | "stt_timeout",
  preEffects: readonly Effect[],
  opts: {
    readonly nullT0Seq?: boolean;
  } = {},
): ReduceResult {
  const captureTimers =
    source === "stt_timeout" ? [] : cancelCaptureTimers(state);
  const immediateEffects: Effect[] = [...preEffects, ...captureTimers];

  if (state.speechInProgress && source !== "stt_timeout") {
    const nextState: SessionContext = state.fallbackPending
      ? state
      : {
          ...state,
          fallbackPending: true,
          fallbackDeferredSource: source,
        };
    return {
      state: nextState,
      effects: immediateEffects,
    };
  }

  const failedTurnId = state.captureTurnId;
  const cleared: SessionContext = {
    ...clearCaptureFields(state),
    turnUserText: "",
  };
  const outcome = source === "stt_timeout" ? "fallback" : "failed";
  return enterFallbackClip(
    cleared,
    source,
    "stt",
    failedTurnId,
    outcome,
    immediateEffects,
    {
      ...(opts.nullT0Seq ? { nullT0Seq: true } : {}),
      skipLog: source !== "stt_timeout",
    },
  );
}

/**
 * Starts the pre-rendered goodbye clip and schedules goodbye_close ([DECIDED R12, N2]).
 */
export function startGoodbyeClip(
  state: SessionContext,
  reason: EndReason,
  config: SessionConfig,
  preEffects: readonly Effect[] = [],
): ReduceResult {
  const clipTurnId = state.nextTurnId;
  let nextState: SessionContext = {
    ...state,
    state: "SPEAKING",
    activeTurnId: clipTurnId,
    activeTurnKind: "clip",
    nextTurnId: clipTurnId + 1,
    fallbackPending: false,
    fallbackDeferredSource: null,
    goodbyeTurnId: clipTurnId,
    goodbyeEndReason: reason,
  };

  const delayMs =
    config.clips.goodbye.bytes / 48 + config.goodbyeCloseGraceMs;
  const goodbyeTimer = scheduleTimeout(nextState, "goodbye_close", delayMs);
  nextState = goodbyeTimer.state;

  return {
    state: nextState,
    effects: [
      ...preEffects,
      { type: "store_clip_turn", turnId: clipTurnId, clip: "goodbye" },
      { type: "send_audio_start", turnId: clipTurnId, kind: "clip" },
      { type: "send_clip", turnId: clipTurnId, clip: "goodbye" },
      { type: "send_agent_audio_end", turnId: clipTurnId },
      goodbyeTimer.effect,
    ],
  };
}

/**
 * Shared post-interrupt capture promotion / continuation ([DECIDED R4, R12]).
 */
export function promoteOrContinueCapture(
  state: SessionContext,
  at: number,
  config: SessionConfig,
  preEffects: readonly Effect[],
): ReduceResult {
  if (state.captureOrigin === "playback" && state.captureTurnId !== null) {
    const captureTurnId = state.captureTurnId;
    if (state.heldFinalText !== "") {
      if (!state.speechInProgress) {
        return startTurnUnlessEcho(state, state.heldFinalText, at, config, preEffects);
      }
      // [DECIDED G7] Row 27 must not start a turn during user speech.
      const mergedCapture = joinTextParts(
        state.heldFinalText,
        state.captureFinalText,
      );
      const partialEffects: Effect[] = state.bufferedPartials.map((text) => ({
        type: "send_transcript_partial",
        turnId: captureTurnId,
        text,
      }));
      return {
        state: {
          ...state,
          state: "LISTENING",
          captureFinalText: mergedCapture,
          heldFinalText: "",
          echoSuspect: false,
          bufferedPartials: [],
        },
        effects: [...preEffects, ...partialEffects],
      };
    }
    if (!state.speechInProgress && state.finalizeAt !== null) {
      const delayMs = Math.max(0, config.sttFinalMs - (at - state.finalizeAt));
      const timer = scheduleTimeout(
        state,
        "stt_final",
        delayMs,
        captureTurnId,
      );
      return {
        state: {
          ...timer.state,
          state: "LISTENING",
          echoSuspect: false,
        },
        effects: [...preEffects, timer.effect],
      };
    }
    const partialEffects: Effect[] = state.bufferedPartials.map((text) => ({
      type: "send_transcript_partial",
      turnId: captureTurnId,
      text,
    }));
    return {
      state: {
        ...state,
        state: "LISTENING",
        echoSuspect: false,
        bufferedPartials: [],
      },
      effects: [...preEffects, ...partialEffects],
    };
  }

  return {
    state: {
      ...state,
      state: "LISTENING",
    },
    effects: [...preEffects],
  };
}

/**
 * Computes and emits turn commit + metrics effects for an interrupted SPEAKING reply turn.
 */
export function buildSpeakingInterruptEffects(
  state: SessionContext,
  playedMs: number,
  config: SessionConfig,
): readonly Effect[] {
  const turnId = state.activeTurnId!;
  const heard = computeHeardPrefix({
    sentences: state.sentences,
    sentence1AudioMs: state.sentence1AudioMs,
    replyAudioMsTotal: state.replyAudioMsTotal,
    playedMs,
    ackSentForTurn: state.ackSentForTurn,
    ackSource: state.ackSource,
    modelAckText: state.modelAckText,
    ackAudioMs: state.ackAudioMs,
    ackClipBytes: config.clips.ack.bytes,
    msPerChar: config.msPerChar,
  });
  return [
    {
      type: "commit_agent_turn",
      turnId,
      text: heard.text,
      ackText: heard.ackText,
      replyText: heard.replyText,
      playedMs,
      interrupted: true,
      heardEstimated: heard.heardEstimated,
      ...continuesField(state),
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
}
