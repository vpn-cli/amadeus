import type {
  Effect,
  EndReason,
  ReduceResult,
  SessionConfig,
  SessionContext,
  TimeoutKey,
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
        ...(turnId !== undefined ? { turnId } : {}),
        details: { eventType },
      },
    ],
  };
}

export function isListeningIdle(state: SessionContext): boolean {
  return (
    state.state === "LISTENING" &&
    state.captureTurnId === null &&
    !state.speechInProgress &&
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

export function cancelThinkingTimers(
  state: SessionContext,
  turnId: number,
): readonly Effect[] {
  return THINKING_TURN_TIMER_KEYS.map((key) =>
    cancelTimeoutEffect(state, key, turnId),
  );
}

export function clearCaptureFields(state: SessionContext): SessionContext {
  return {
    ...state,
    captureTurnId: null,
    captureOrigin: null,
    finalizeAt: null,
    heldFinalText: "",
    lastInterimText: "",
    bufferedPartials: [],
    speechInProgress: false,
    sttTurnOpen: false,
    echoSuspect: false,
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
    toolUseRetried: false,
    pendingToolCallIds: [],
    ackSentForTurn: false,
    ackPlaying: false,
    speakableChars: 0,
    sentences: [],
    sentence1AudioMs: null,
    replyAudioMsTotal: null,
  };
}

/**
 * Promotes an open capture into a THINKING reply turn ([DECIDED R12, N3, N4]).
 * Shared by Row 13 (STT_FINAL), Row 27 (INTERRUPT with heldFinalText), and Row 28.
 */
export function startTurn(
  state: SessionContext,
  text: string,
  at: number,
  config: SessionConfig,
  preEffects: readonly Effect[] = [],
): ReduceResult {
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
    heldFinalText: "",
    lastInterimText: "",
    bufferedPartials: [],
    sttTurnOpen: false,
    echoSuspect: false,
    reqGen: nextReqGen,
    llmModelIndex: 0,
    llmPhaseStartedAt: at,
    toolUseRetried: false,
    pendingToolCallIds: [],
    ackSentForTurn: false,
    ackPlaying: false,
    speakableChars: 0,
    sentences: [],
    sentence1AudioMs: null,
    replyAudioMsTotal: null,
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
 * Enters a fallback clip turn in SPEAKING ([DECIDED R6, R8, N1, N2]).
 */
export function enterFallbackClip(
  state: SessionContext,
  logEvent: string,
  failedTurnId: number | null,
  outcome: "fallback" | "failed",
  preEffects: readonly Effect[] = [],
  opts: {
    readonly nullT0Seq?: boolean;
    readonly logDetails?: Readonly<Record<string, unknown>>;
  } = {},
): ReduceResult {
  const clipTurnId = state.nextTurnId;
  const nextState: SessionContext = {
    ...state,
    state: "SPEAKING",
    activeTurnId: clipTurnId,
    activeTurnKind: "clip",
    nextTurnId: clipTurnId + 1,
  };

  const effects: Effect[] = [
    ...preEffects,
    {
      type: "log",
      level: "warn",
      event: logEvent,
      ...(failedTurnId !== null ? { turnId: failedTurnId } : {}),
      ...(opts.logDetails !== undefined ? { details: opts.logDetails } : {}),
    },
  ];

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
    { type: "store_clip_turn", turnId: clipTurnId, clip: "fallback" },
    { type: "send_audio_start", turnId: clipTurnId, kind: "clip" },
    { type: "send_clip", turnId: clipTurnId, clip: "fallback" },
    { type: "send_agent_audio_end", turnId: clipTurnId },
  );

  return { state: nextState, effects };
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
