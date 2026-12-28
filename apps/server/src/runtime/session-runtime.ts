import type {
  AudioStartKind,
  ClientLatencySource,
  EndReason,
  ServerJsonEvent,
} from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import type {
  SttSession,
  TtsSession,
  VadSegmenter,
} from "../adapters/types.js";
import type { TurnTimer } from "../metrics/turn-timer.js";
import { mergeKnownOrderIds } from "../pipeline/order-intent.js";
import type { CallRecordPort } from "../record/call-recorder.js";
import { createInitialContext } from "../session/config.js";
import { reduceWithState } from "../session/emit-state.js";
import type {
  Effect,
  ReducerEvent,
  SessionConfig,
  SessionContext,
} from "../session/types.js";
import { PreRollRing } from "../vad/preroll.js";
import { PacedAudioSink } from "./audio-sink.js";
import type { Clock } from "./clock.js";
import { EventQueue } from "./event-queue.js";
import {
  runBurstSttPreroll,
  runFeedStt,
  runFeedVad,
  runSttFinalize,
} from "./executors/audio.js";
import {
  DEFAULT_SYSTEM_PROMPT,
  makeRequestKey,
  type AudioSinkCallbacks,
  type AudioSinkPort,
  type LlmEmptyDiagnostics,
  type RuntimeExecutorContext,
  type SessionRuntimeOptions,
  type SessionTransport,
  type TurnReplyStream,
  type TurnToolContext,
} from "./executors/context.js";
import {
  abortAllControllers,
  abortTurnRequests,
  cancelTimeout,
  closeProviders,
  runPrewarm,
  scheduleTimeout,
} from "./executors/lifecycle.js";
import { runQueueReplySentences, runStartLlm } from "./executors/llm.js";
import {
  createTurnDetectorState,
  runAbortTurnDetector,
  runFeedTurnDetector,
  runStartTurnDetector,
} from "./executors/turn-detector.js";
import { executeStoreEffect } from "./executors/store.js";
import { runFailPendingTools, runTools } from "./executors/tools.js";
import {
  runAckTts,
  runFlushChunker,
  runStreamLlmTokens,
} from "./executors/tts.js";
import { executeWsEffect } from "./executors/ws.js";
import { selectFallbackClipVariant } from "./fallback-clip.js";
import type { TimerScheduler } from "./timers.js";

export {
  DEFAULT_SYSTEM_PROMPT,
  type AudioSinkCallbacks,
  type AudioSinkPort,
  type SessionRuntimeOptions,
  type SessionTransport,
};

const MAX_MIC_FRAMES_CACHED = 256;

/**
 * Impure session runtime coordinator: owns the FIFO event queue, invokes the
 * pure reducer, and dispatches effects to domain executors.
 */
export class SessionRuntime {
  readonly #config: SessionConfig;
  readonly #clock: Clock;
  readonly #scheduler: TimerScheduler;
  readonly #log: FastifyBaseLogger;
  readonly #turnTimer: TurnTimer;
  readonly #audioSink: AudioSinkPort;
  readonly #queue: EventQueue<ReducerEvent>;
  readonly #ctx: RuntimeExecutorContext;

  #state: SessionContext;
  #closed = false;
  #providersClosed = false;
  #lastSilentEnd = false;
  #endReason: EndReason | null = null;
  /** The record tap of the call. It is null with no port and after close(). */
  #callRecord: CallRecordPort | null;
  #callRecordFailed = false;

  #vadSession: VadSegmenter | null = null;
  #sttSession: SttSession | null = null;
  #ttsSession: TtsSession | null = null;

  readonly #preRollRing = new PreRollRing();
  readonly #micFrames = new Map<number, Uint8Array>();
  readonly #abortControllers = new Map<string, AbortController>();
  readonly #pendingReplyTexts = new Map<string, string>();
  readonly #replyStreams = new Map<string, TurnReplyStream>();
  readonly #knownIdsByTurn = new Map<number, Set<string>>();
  readonly #toolContexts = new Map<number, TurnToolContext>();
  readonly #replyFirstSent = new Set<string>();
  readonly #pendingTtsDone = new Map<string, number>();
  readonly #activeReplyKeyByTurn = new Map<number, string>();
  readonly #llmEmptyDiagnostics = new Map<number, LlmEmptyDiagnostics>();
  readonly #lastLlmPhaseAttempt = new Map<
    number,
    { readonly isFollowUp: boolean; readonly modelIndex: number }
  >();
  readonly #deferredEndJson: ServerJsonEvent[] = [];
  #knownOrderIds: readonly string[] = [];

  #lastSpeechStartSeq: number | null = null;
  #echoRefAt: number | null = null;
  #cancelPing: (() => void) | null = null;
  #lastPingSentAt: number | null = null;

  constructor(options: SessionRuntimeOptions) {
    this.#config = options.config;
    this.#clock = options.clock;
    this.#scheduler = options.scheduler;
    this.#log = options.logger.child({ sessionId: options.sessionId });
    this.#turnTimer = options.turnTimer;
    this.#state = createInitialContext(options.sessionId, options.config);
    this.#callRecord = options.callRecord ?? null;

    const sinkFactory =
      options.createAudioSink ??
      ((callbacks: AudioSinkCallbacks) =>
        new PacedAudioSink({
          clock: options.clock,
          scheduler: options.scheduler,
          transport: options.transport,
          logger: this.#log,
          callbacks,
        }));

    this.#audioSink = sinkFactory({
      onFirstFrameSent: (turnId, kind, at) => {
        if (this.#closed) {
          return;
        }
        if (kind === "ack") {
          this.#turnTimer.recordFirstAckSent(turnId, at);
          return;
        }
        if (kind === "reply") {
          const activeKey = this.#activeReplyKeyByTurn.get(turnId);
          if (!activeKey || this.#replyFirstSent.has(activeKey)) {
            return;
          }
          const sep = activeKey.indexOf(":");
          const reqGen = Number(activeKey.slice(sep + 1));
          this.#replyFirstSent.add(activeKey);
          this.#turnTimer.recordFirstReplySent(turnId, at);
          this.enqueue({ type: "FIRST_AUDIO", at, turnId, reqGen });

          const deferredBytes = this.#pendingTtsDone.get(activeKey);
          if (deferredBytes !== undefined) {
            this.#pendingTtsDone.delete(activeKey);
            this.enqueue({
              type: "TTS_DONE",
              at,
              turnId,
              reqGen,
              totalBytes: deferredBytes,
            });
          }
        }
      },
      ...(this.#callRecord !== null
        ? {
            onFrameSent: (
              turnId: number,
              _kind: AudioStartKind,
              pcm24k: Uint8Array,
            ) => {
              const rec = this.#callRecord;
              if (rec === null) {
                return;
              }
              try {
                rec.agentFrame(turnId, pcm24k);
              } catch (err) {
                this.reportCallRecordError(err);
              }
            },
          }
        : {}),
    });

    this.#ctx = {
      sessionId: options.sessionId,
      config: options.config,
      clock: options.clock,
      scheduler: options.scheduler,
      log: this.#log,
      vadAdapter: options.vadAdapter,
      sttAdapter: options.sttAdapter,
      llmAdapters: options.llmAdapters,
      ttsAdapter: options.ttsAdapter,
      toolExecutor: options.toolExecutor,
      clipSource: options.clipSource,
      turnStore: options.turnStore,
      turnTimer: options.turnTimer,
      transport: options.transport,
      audioSink: this.#audioSink,
      systemPrompt: options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
      ...(options.agentErrorClip !== undefined
        ? { agentErrorClip: options.agentErrorClip }
        : {}),
      ...(options.contextPlacement !== undefined
        ? { contextPlacement: options.contextPlacement }
        : {}),
      ...(options.historyTokenCap !== undefined
        ? { historyTokenCap: options.historyTokenCap }
        : {}),
      ...(options.turnDetection !== undefined
        ? {
            turnDetection: options.turnDetection,
            turnDetectorState: createTurnDetectorState(),
          }
        : {}),
      abortControllers: this.#abortControllers,
      pendingReplyTexts: this.#pendingReplyTexts,
      replyStreams: this.#replyStreams,
      knownIdsByTurn: this.#knownIdsByTurn,
      toolContexts: this.#toolContexts,
      replyFirstSent: this.#replyFirstSent,
      pendingTtsDone: this.#pendingTtsDone,
      activeReplyKeyByTurn: this.#activeReplyKeyByTurn,
      llmEmptyDiagnostics: this.#llmEmptyDiagnostics,
      lastLlmPhaseAttempt: this.#lastLlmPhaseAttempt,
      deferredEndJson: this.#deferredEndJson,
      getKnownOrderIds: () => this.#knownOrderIds,
      recordKnownOrderIds: (ids) => {
        if (ids.length > 0) {
          this.#knownOrderIds = mergeKnownOrderIds(this.#knownOrderIds, ids);
        }
      },
      isClosed: () => this.#closed,
      getState: () => this.#state,
      enqueue: (event) => this.enqueue(event),
      getMicFrame: (seq) => this.#micFrames.get(seq),
      burstPrerollFrom: (fromSeq) => this.#preRollRing.burstFrom(fromSeq),
      getLastSpeechStartSeq: () => {
        if (this.#lastSpeechStartSeq === null) {
          throw new Error(
            "Missing speech_confirm startSeq before burst_stt_preroll",
          );
        }
        return this.#lastSpeechStartSeq;
      },
      setLastSpeechStartSeq: (seq) => {
        this.#lastSpeechStartSeq = seq;
      },
      getEchoRefAt: () => this.#echoRefAt,
      setEchoRefAt: (at) => {
        this.#echoRefAt = at;
      },
      isLastSilentEnd: () => this.#lastSilentEnd,
      getEndReason: () => this.#endReason,
      setEndReason: (reason) => {
        this.#endReason = reason;
      },
      getVadSession: () => this.#vadSession,
      getSttSession: () => this.#sttSession,
      getTtsSession: () => this.#ttsSession,
      setSessions: (vad, stt, tts) => {
        this.#vadSession = vad;
        this.#sttSession = stt;
        this.#ttsSession = tts;
      },
      clearSessions: () => {
        const vad = this.#vadSession;
        const stt = this.#sttSession;
        const tts = this.#ttsSession;
        this.#vadSession = null;
        this.#sttSession = null;
        this.#ttsSession = null;
        return { vad, stt, tts };
      },
      isProvidersClosed: () => this.#providersClosed,
      markProvidersClosed: () => {
        this.#providersClosed = true;
      },
      setLastPingSentAt: (at) => {
        this.#lastPingSentAt = at;
      },
      getCancelPing: () => this.#cancelPing,
      setCancelPing: (cancel) => {
        this.#cancelPing = cancel;
      },
    };

    this.#queue = new EventQueue<ReducerEvent>({
      onEvent: (event) => this.processEvent(event),
      onLateEvent: (event) => {
        this.#log.debug({ eventType: event.type }, "late_runtime_event_dropped");
      },
    });
  }

  get state(): SessionContext {
    return this.#state;
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  /** Visible for tests. */
  getEchoRefAt(): number | null {
    return this.#echoRefAt;
  }

  startSession(timezone: string, protocolVersion: number): void {
    this.enqueue({
      type: "SESSION_START",
      at: this.#clock.now(),
      timezone,
      protocolVersion,
    });
  }

  handleMicFrame(frameBytes: Uint8Array): void {
    const at = this.#clock.now();
    if (
      frameBytes.byteLength === 640 &&
      this.#state.state !== "IDLE" &&
      this.#state.state !== "ENDED"
    ) {
      const seq = this.#state.micSeq;
      this.#micFrames.set(seq, frameBytes);
      this.#preRollRing.push(seq, frameBytes);
      if (this.#micFrames.size > MAX_MIC_FRAMES_CACHED) {
        const oldest = this.#micFrames.keys().next().value;
        if (oldest !== undefined) {
          this.#micFrames.delete(oldest);
        }
      }
      this.#turnTimer.recordMicFrame(seq, at);
      const rec = this.#callRecord;
      if (rec !== null) {
        try {
          rec.micFrame(seq, frameBytes);
        } catch (err) {
          this.reportCallRecordError(err);
        }
      }
    }
    this.enqueue({
      type: "MIC_FRAME",
      at,
      byteLength: frameBytes.byteLength,
    });
  }

  handlePlaybackDone(turnId: number, playedMs: number): void {
    const rec = this.#callRecord;
    if (rec !== null) {
      try {
        rec.playback(turnId, playedMs, false);
      } catch (err) {
        this.reportCallRecordError(err);
      }
    }
    const wsRttMs = this.#turnTimer.getWsRttMs(this.#config.wsRttCapMs);
    this.enqueue({
      type: "PLAYBACK_DONE",
      at: this.#clock.now(),
      turnId,
      playedMs,
      wsRttMs,
    });
  }

  handleInterrupt(
    turnId: number,
    playedMs: number,
    detectToStopMs: number,
  ): void {
    const rec = this.#callRecord;
    if (rec !== null) {
      try {
        rec.playback(turnId, playedMs, true);
      } catch (err) {
        this.reportCallRecordError(err);
      }
    }
    this.enqueue({
      type: "INTERRUPT",
      at: this.#clock.now(),
      turnId,
      playedMs,
      detectToStopMs,
    });
  }

  handleResume(turnId: number, playedMs: number, pausedMs: number): void {
    this.enqueue({
      type: "RESUME",
      at: this.#clock.now(),
      turnId,
      playedMs,
      pausedMs,
    });
  }

  handleEndCall(): void {
    this.enqueue({ type: "END_CALL", at: this.#clock.now() });
  }

  handleClientTurnMetrics(
    turnId: number,
    totalClientMs: number,
    clientLatencySource: ClientLatencySource,
  ): void {
    if (this.#closed) {
      return;
    }
    this.#ctx.turnStore.updateClientLatency(
      turnId,
      totalClientMs,
      clientLatencySource,
    );
  }

  handleWsClose(): void {
    this.enqueue({ type: "WS_CLOSE", at: this.#clock.now() });
  }

  handlePong(): void {
    if (this.#closed || this.#lastPingSentAt === null) {
      return;
    }
    const rtt = Math.max(0, this.#clock.now() - this.#lastPingSentAt);
    this.#turnTimer.recordWsRtt(rtt);
  }

  /**
   * Injects a reducer event safely onto the FIFO queue.
   */
  enqueue(event: ReducerEvent): void {
    try {
      this.#queue.enqueue(event);
    } catch (err) {
      this.#log.error({ err, eventType: event.type }, "runtime_enqueue_error");
    }
  }

  /**
   * Closes the runtime idempotently, cancelling all timers and closing adapters.
   */
  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#queue.close();
    if (this.#cancelPing) {
      this.#cancelPing();
      this.#cancelPing = null;
    }
    this.#scheduler.cancelAll();
    this.#audioSink.dropAll();
    abortAllControllers(this.#ctx);
    closeProviders(this.#ctx);
    const rec = this.#callRecord;
    if (rec !== null) {
      this.#callRecord = null;
      try {
        rec.end(this.#endReason);
      } catch (err) {
        this.reportCallRecordError(err);
      }
    }
  }

  /**
   * Logs the first error of the record port. The call continues, and later
   * errors of the same call get no log.
   */
  private reportCallRecordError(err: unknown): void {
    if (this.#callRecordFailed) {
      return;
    }
    this.#callRecordFailed = true;
    this.#log.warn({ err }, "call_record_port_failed");
  }

  /** Gives the VAD end of a turn (t0Seq) to the record port, if the call has one. */
  private recordUserSpeechEnd(turnId: number, t0Seq: number): void {
    if (this.#callRecord === null) {
      return;
    }
    try {
      this.#callRecord.userSpeechEnd(turnId, t0Seq);
    } catch (err) {
      this.reportCallRecordError(err);
    }
  }

  private processEvent(event: ReducerEvent): void {
    if (this.#closed) {
      this.#log.debug({ eventType: event.type }, "late_runtime_event_dropped");
      return;
    }

    this.#log.debug({ event }, "reducer_event");
    const result = reduceWithState(this.#state, event, this.#config);
    this.#state = result.state;
    this.#lastSilentEnd = result.silentEnd === true;
    if (!this.#state.echoSuspect && this.#echoRefAt !== null) {
      this.#echoRefAt = null;
    }

    if (
      event.type === "INTERRUPT" &&
      result.effects.some(
        (effect) =>
          effect.type === "flush_turn_metrics" &&
          effect.turnId === event.turnId &&
          effect.outcome === "interrupted" &&
          effect.interrupted,
      )
    ) {
      this.#turnTimer.recordInterrupt(event.turnId, event.detectToStopMs);
    }

    for (const effect of result.effects) {
      this.#log.debug({ effect }, "reducer_effect");
      this.executeEffect(effect);
    }

    if (this.#state.state === "ENDED" && !this.#closed) {
      this.close();
    }
  }

  private executeEffect(effect: Effect): void {
    switch (effect.type) {
      case "start_prewarm":
        this.#ctx.turnStore.createSession?.({
          timezone: this.#state.timezone,
          startedAt: this.#clock.wallNow(),
        });
        runPrewarm(this.#ctx);
        return;

      case "close_providers":
        closeProviders(this.#ctx);
        return;

      case "close_ws":
      case "send_session_ready":
      case "send_state":
      case "send_transcript_partial":
      case "send_transcript_final":
      case "send_agent_text":
      case "send_tool_status":
      case "send_turn_metrics":
      case "send_error":
      case "send_call_ended":
      case "log":
        executeWsEffect(this.#ctx, effect);
        return;

      case "send_audio_start":
        this.#audioSink.sendAudioStart(effect.turnId, effect.kind);
        return;

      case "send_clip": {
        const agentErrorClip = this.#ctx.agentErrorClip;
        const pcm =
          effect.clip === "fallback" &&
          agentErrorClip !== undefined &&
          selectFallbackClipVariant(effect.fallbackCause, agentErrorClip) ===
            "agent_error"
            ? agentErrorClip
            : this.#ctx.clipSource.getClip(effect.clip);
        const kind = effect.clip === "ack" ? "ack" : "clip";
        this.#audioSink.enqueuePcm(effect.turnId, kind, pcm);
        return;
      }

      case "speak_ack_text":
        runAckTts(this.#ctx, effect.turnId, effect.reqGen, effect.text);
        return;

      case "send_agent_audio_end":
        this.#audioSink.endTurn(effect.turnId);
        return;

      case "schedule_timeout":
        scheduleTimeout(this.#ctx, effect);
        return;

      case "cancel_timeout":
        cancelTimeout(this.#ctx, effect);
        return;

      case "create_turn_abort":
        this.#abortControllers.set(
          makeRequestKey(effect.turnId, effect.reqGen),
          new AbortController(),
        );
        // A merged turn starts again with the same id after abort_turn.
        this.#audioSink.openTurn?.(effect.turnId);
        return;

      case "abort_turn":
        abortTurnRequests(this.#ctx, effect.turnId);
        runAbortTurnDetector(this.#ctx, effect.turnId);
        this.#audioSink.abortTurn(effect.turnId);
        for (const streamKey of this.#replyStreams.keys()) {
          if (streamKey.startsWith(`${effect.turnId}:`)) {
            this.#replyStreams.delete(streamKey);
          }
        }
        return;

      case "feed_vad":
        runFeedVad(this.#ctx, effect.micSeq, effect.at);
        return;

      case "feed_stt":
        runFeedStt(this.#ctx, effect.micSeq);
        runFeedTurnDetector(this.#ctx, effect.micSeq);
        return;

      case "burst_stt_preroll": {
        const rec = this.#callRecord;
        const startSeq = this.#lastSpeechStartSeq;
        if (rec !== null && startSeq !== null) {
          try {
            rec.userSpeechStart(effect.turnId, startSeq);
          } catch (err) {
            this.reportCallRecordError(err);
          }
        }
        runBurstSttPreroll(this.#ctx, effect.turnId);
        runStartTurnDetector(this.#ctx, effect.turnId);
        return;
      }

      case "stt_finalize":
        runSttFinalize(this.#ctx, effect.turnId);
        return;

      case "set_echo_reference":
        this.#echoRefAt = effect.refAt;
        return;

      case "start_llm":
        runStartLlm(this.#ctx, effect.turnId, effect.reqGen, effect.modelIndex);
        return;

      case "queue_reply_sentences":
        runQueueReplySentences(this.#ctx, effect);
        return;

      case "stream_llm_tokens":
        runStreamLlmTokens(this.#ctx, effect.turnId, effect.reqGen);
        return;

      case "flush_chunker":
        runFlushChunker(this.#ctx, effect.turnId, effect.reqGen);
        return;

      case "run_tools":
        runTools(this.#ctx, effect.turnId, effect.reqGen, effect.calls);
        return;

      case "fail_pending_tools":
        runFailPendingTools(this.#ctx, effect.turnId, effect.callIds, effect.error);
        return;

      case "record_vad_end":
        this.#turnTimer.recordVadEnd(
          effect.turnId,
          effect.t0Seq,
          this.#clock.now(),
          effect.vadEndMs,
        );
        this.recordUserSpeechEnd(effect.turnId, effect.t0Seq);
        return;

      case "record_mic_end":
        // Only the call record: the turn timer keeps its rows for real turns.
        this.recordUserSpeechEnd(effect.turnId, effect.t0Seq);
        return;

      case "upsert_user_turn":
      case "commit_agent_turn":
      case "store_clip_turn":
      case "enqueue_tool_call":
      case "flush_turn_metrics":
      case "persist_error":
      case "persist_session_end":
        executeStoreEffect(this.#ctx, effect);
        return;
    }
  }
}
