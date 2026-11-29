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
  type SttAdapter,
  type SttEvent,
  type SttSession,
  type ToolExecutor,
  type TtsAdapter,
  type TtsSession,
  type VadSegmenter,
  type VadSegmenterAdapter,
} from "../adapters/types.js";
import type { TurnTimer } from "../metrics/turn-timer.js";
import { createInitialContext } from "../session/config.js";
import { reduceWithState } from "../session/emit-state.js";
import type {
  Effect,
  ReducerEvent,
  SessionConfig,
  SessionContext,
  ToolCallRef,
} from "../session/types.js";
import type { Clock } from "./clock.js";
import { PacedAudioSink } from "./audio-sink.js";
import { EventQueue } from "./event-queue.js";
import type { TimerScheduler } from "./timers.js";
import type { TurnStore } from "./turn-store.js";

export const DEFAULT_SYSTEM_PROMPT =
  "You are a concise voice support assistant. Reply in one or two short natural spoken sentences using plain text only, with no markdown, symbols, or lists. You can use tools. When the user asks for the time or date, or about an order, call the matching tool immediately. Never ask for a timezone; the time tool defaults to the user's local timezone. Never say you are checking something unless you call the tool in the same reply.";

const CLIP_TEXT: Readonly<Record<"fallback" | "goodbye", string>> = {
  fallback: "Sorry, I didn't catch that. Could you repeat?",
  goodbye: "Goodbye.",
};

const WS_PING_INTERVAL_MS = 5000;
const PCM_BYTES_PER_MS = 48;
const MAX_MIC_FRAMES_CACHED = 256;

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
}

export interface AudioSinkPort {
  sendAudioStart(turnId: number, kind: AudioStartKind): void;
  enqueuePcm(turnId: number, kind: AudioStartKind, pcm24k: Uint8Array): void;
  endTurn(turnId: number): void;
  abortTurn(turnId: number): void;
  drainUnpaced(): void;
  dropAll(): void;
  hasPending(): boolean;
  getTelemetry(): {
    readonly bufferedAmount: number;
    readonly maxBufferedAmount: number;
  };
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
}

interface PendingToolCall {
  readonly callId: string;
  readonly name: string;
  readonly argumentsJson: string;
}

interface TurnToolContext {
  readonly messages: LlmMessage[];
  readonly pendingCalls: Map<string, PendingToolCall>;
  readonly resultsByCallId: Map<string, { readonly name: string; readonly json: string }>;
  preToolText: string;
  lastAssistantCalls: readonly {
    readonly id: string;
    readonly name: string;
    readonly argumentsJson: string;
  }[];
  hasFollowUp: boolean;
}

function toStageErrorDetails(err: unknown, defaultStage: PipelineStage): {
  readonly stage: PipelineStage;
  readonly code: string;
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

function makeRequestKey(turnId: number, reqGen: number): string {
  return `${turnId}:${reqGen}`;
}

/**
 * Impure session runtime orchestrating the pure reducer, clock, timers,
 * fake/real adapters, TurnStore, TurnTimer, and paced AudioSink.
 */
export class SessionRuntime {
  readonly #sessionId: string;
  readonly #config: SessionConfig;
  readonly #clock: Clock;
  readonly #scheduler: TimerScheduler;
  readonly #log: FastifyBaseLogger;
  readonly #vadAdapter: VadSegmenterAdapter;
  readonly #sttAdapter: SttAdapter;
  readonly #llmAdapters: readonly LlmAdapter[];
  readonly #ttsAdapter: TtsAdapter;
  readonly #toolExecutor: ToolExecutor;
  readonly #clipSource: ClipSource;
  readonly #turnStore: TurnStore;
  readonly #turnTimer: TurnTimer;
  readonly #transport: SessionTransport;
  readonly #audioSink: AudioSinkPort;
  readonly #systemPrompt: string;
  readonly #queue: EventQueue<ReducerEvent>;

  #state: SessionContext;
  #closed = false;
  #providersClosed = false;
  #lastSilentEnd = false;
  #endReason: EndReason | null = null;

  #vadSession: VadSegmenter | null = null;
  #sttSession: SttSession | null = null;
  #ttsSession: TtsSession | null = null;

  readonly #micFrames = new Map<number, Uint8Array>();
  readonly #abortControllers = new Map<string, AbortController>();
  readonly #pendingReplyTexts = new Map<string, string>();
  readonly #toolContexts = new Map<number, TurnToolContext>();
  readonly #replyFirstSent = new Set<string>();
  readonly #pendingTtsDone = new Map<string, number>();
  readonly #activeReplyKeyByTurn = new Map<number, string>();
  readonly #deferredEndJson: ServerJsonEvent[] = [];

  #cancelPing: (() => void) | null = null;
  #lastPingSentAt: number | null = null;

  constructor(options: SessionRuntimeOptions) {
    this.#sessionId = options.sessionId;
    this.#config = options.config;
    this.#clock = options.clock;
    this.#scheduler = options.scheduler;
    this.#log = options.logger.child({ sessionId: options.sessionId });
    this.#vadAdapter = options.vadAdapter;
    this.#sttAdapter = options.sttAdapter;
    this.#llmAdapters = options.llmAdapters;
    this.#ttsAdapter = options.ttsAdapter;
    this.#toolExecutor = options.toolExecutor;
    this.#clipSource = options.clipSource;
    this.#turnStore = options.turnStore;
    this.#turnTimer = options.turnTimer;
    this.#transport = options.transport;
    this.#systemPrompt = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    this.#state = createInitialContext(options.sessionId, options.config);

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
    });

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
      if (this.#micFrames.size > MAX_MIC_FRAMES_CACHED) {
        const oldest = this.#micFrames.keys().next().value;
        if (oldest !== undefined) {
          this.#micFrames.delete(oldest);
        }
      }
      this.#turnTimer.recordMicFrame(seq, at);
    }
    this.enqueue({
      type: "MIC_FRAME",
      at,
      byteLength: frameBytes.byteLength,
    });
  }

  handlePlaybackDone(turnId: number, playedMs: number): void {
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
    this.enqueue({
      type: "INTERRUPT",
      at: this.#clock.now(),
      turnId,
      playedMs,
      detectToStopMs,
    });
  }

  handleEndCall(): void {
    this.enqueue({ type: "END_CALL", at: this.#clock.now() });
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
    this.abortAllControllers();
    this.closeProviders();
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
        this.runPrewarm();
        return;

      case "close_providers":
        this.closeProviders();
        return;

      case "close_ws":
        if (this.#lastSilentEnd) {
          this.#audioSink.dropAll();
          this.#deferredEndJson.length = 0;
        } else {
          this.#audioSink.drainUnpaced();
          for (const msg of this.#deferredEndJson.splice(0)) {
            this.#transport.sendJson(msg);
          }
        }
        this.#transport.close(effect.code, this.#endReason ?? "closed");
        return;

      case "send_session_ready":
        this.#transport.sendJson({
          type: "session_ready",
          session_id: effect.sessionId,
          protocol_version: 1,
          timezone: effect.timezone,
        });
        return;

      case "send_state": {
        const msg: ServerJsonEvent = { type: "state", state: effect.state };
        if (
          effect.state === "ENDED" &&
          !this.#lastSilentEnd &&
          this.#audioSink.hasPending()
        ) {
          this.#deferredEndJson.push(msg);
        } else {
          this.#transport.sendJson(msg);
        }
        return;
      }

      case "send_transcript_partial":
        this.#transport.sendJson({
          type: "transcript_partial",
          turn_id: effect.turnId,
          text: effect.text,
        });
        return;

      case "send_transcript_final":
        this.#transport.sendJson({
          type: "transcript_final",
          turn_id: effect.turnId,
          text: effect.text,
        });
        return;

      case "send_agent_text":
        this.#transport.sendJson({
          type: "agent_text",
          turn_id: effect.turnId,
          sentence_idx: effect.idx,
          text: effect.text,
        });
        return;

      case "send_tool_status":
        this.#transport.sendJson({
          type: "tool_status",
          turn_id: effect.turnId,
          name: effect.name,
          phase: effect.phase,
        });
        return;

      case "send_audio_start":
        this.#audioSink.sendAudioStart(effect.turnId, effect.kind);
        return;

      case "send_clip": {
        const pcm = this.#clipSource.getClip(effect.clip);
        const kind = effect.clip === "ack" ? "ack" : "clip";
        this.#audioSink.enqueuePcm(effect.turnId, kind, pcm);
        return;
      }

      case "speak_ack_text":
        this.runAckTts(effect.turnId, effect.reqGen, effect.text);
        return;

      case "send_agent_audio_end":
        this.#audioSink.endTurn(effect.turnId);
        return;

      case "send_turn_metrics": {
        const metrics = this.#turnTimer.buildMetrics(
          effect.turnId,
          effect.outcome,
          effect.interrupted,
        );
        const sinkTel = this.#audioSink.getTelemetry();
        const wsRttMs = this.#turnTimer.getWsRttMs(this.#config.wsRttCapMs);
        this.#log.debug(
          {
            turnId: effect.turnId,
            wsRttMs,
            wsBufferedAmount: sinkTel.bufferedAmount,
            maxWsBufferedAmount: sinkTel.maxBufferedAmount,
          },
          "turn_telemetry",
        );
        this.#transport.sendJson({
          type: "turn_metrics",
          ...metrics,
        });
        return;
      }

      case "send_error":
        this.#transport.sendJson({
          type: "error",
          code: effect.code,
          stage: effect.stage,
          message: effect.message,
          recoverable: effect.recoverable,
        });
        return;

      case "send_call_ended": {
        this.#endReason = effect.reason;
        const msg: ServerJsonEvent = {
          type: "call_ended",
          reason: effect.reason,
        };
        if (!this.#lastSilentEnd && this.#audioSink.hasPending()) {
          this.#deferredEndJson.push(msg);
        } else {
          this.#transport.sendJson(msg);
        }
        return;
      }

      case "schedule_timeout":
        this.#scheduler.scheduleKeyed(
          effect.key,
          effect.gen,
          effect.delayMs,
          (firedGen) => {
            if (this.#closed) {
              this.#log.debug(
                { key: effect.key, gen: firedGen },
                "late_timer_dropped",
              );
              return;
            }
            this.enqueue({
              type: "TIMEOUT",
              at: this.#clock.now(),
              key: effect.key,
              gen: firedGen,
              ...(effect.turnId !== undefined
                ? { turnId: effect.turnId }
                : {}),
            });
          },
        );
        return;

      case "cancel_timeout":
        this.#scheduler.cancelKeyed(effect.key, effect.gen);
        return;

      case "create_turn_abort": {
        const key = makeRequestKey(effect.turnId, effect.reqGen);
        this.#abortControllers.set(key, new AbortController());
        return;
      }

      case "abort_turn": {
        this.abortTurnRequests(effect.turnId);
        this.#audioSink.abortTurn(effect.turnId);
        return;
      }

      case "feed_vad":
        this.runFeedVad(effect.micSeq, effect.at);
        return;

      case "feed_stt": {
        const frame = this.#micFrames.get(effect.micSeq);
        if (frame && this.#sttSession) {
          try {
            this.#sttSession.push(frame);
          } catch (err) {
            this.emitStageError("stt", err, {
              turnId: this.#state.captureTurnId ?? undefined,
            });
          }
        }
        return;
      }

      case "burst_stt_preroll":
        // Full 500 ms Silero pre-roll buffer arrives in Task 5b.
        return;

      case "stt_finalize":
        this.runSttFinalize(effect.turnId);
        return;

      case "set_echo_reference":
        // Provisional echo carry-over (VOICED_AFTER_REF) arrives in Task 5b.
        return;

      case "start_llm":
        this.runStartLlm(effect.turnId, effect.reqGen, effect.modelIndex);
        return;

      case "stream_llm_tokens":
        this.runStreamLlmTokens(effect.turnId, effect.reqGen);
        return;

      case "flush_chunker":
        // Non-streaming 5a pushes full reply and ends TTS in stream_llm_tokens.
        return;

      case "run_tools":
        this.runTools(effect.turnId, effect.reqGen, effect.calls);
        return;

      case "fail_pending_tools":
        this.runFailPendingTools(effect.turnId, effect.callIds, effect.error);
        return;

      case "record_vad_end":
        this.#turnTimer.recordVadEnd(
          effect.turnId,
          effect.t0Seq,
          this.#clock.now(),
          effect.vadEndMs,
        );
        return;

      case "upsert_user_turn":
        this.#turnStore.upsertUserTurn(
          effect.turnId,
          effect.text,
          this.#clock.wallNow(),
        );
        return;

      case "commit_agent_turn":
        this.#turnStore.commitAgentTurn({
          turnId: effect.turnId,
          text: effect.text,
          ackText: effect.ackText,
          replyText: effect.replyText,
          playedMs: effect.playedMs,
          interrupted: effect.interrupted,
          heardEstimated: effect.heardEstimated,
          createdAt: this.#clock.wallNow(),
        });
        return;

      case "store_clip_turn":
        this.#turnStore.storeClipTurn({
          turnId: effect.turnId,
          clip: effect.clip,
          text: CLIP_TEXT[effect.clip],
          createdAt: this.#clock.wallNow(),
        });
        return;

      case "enqueue_tool_call": {
        const ctx = this.#toolContexts.get(effect.turnId);
        const callInfo = ctx?.pendingCalls.get(effect.callId);
        const resInfo = ctx?.resultsByCallId.get(effect.callId);
        this.#turnStore.enqueueToolCall({
          turnId: effect.turnId,
          callId: effect.callId,
          name: effect.name,
          argsJson: callInfo?.argumentsJson ?? "{}",
          resultJson:
            resInfo?.json ??
            (effect.error ? JSON.stringify({ error: effect.error }) : "{}"),
          ok: effect.ok,
          durationMs: effect.durationMs,
          createdAt: this.#clock.wallNow(),
        });
        return;
      }

      case "flush_turn_metrics": {
        const metrics = this.#turnTimer.buildMetrics(
          effect.turnId,
          effect.outcome,
          effect.interrupted,
          effect.nullT0Seq !== undefined
            ? { nullT0Seq: effect.nullT0Seq }
            : undefined,
        );
        this.#turnStore.flushTurnMetrics(
          metrics,
          effect.excludeFromHistory !== undefined
            ? { excludeFromHistory: effect.excludeFromHistory }
            : undefined,
        );
        this.#toolContexts.delete(effect.turnId);
        return;
      }

      case "persist_error":
        this.#turnStore.persistError({
          turnId: effect.turnId,
          stage: effect.stage,
          code: effect.code,
          message: effect.message,
          recoverable: effect.recoverable,
          at: this.#clock.wallNow(),
        });
        return;

      case "persist_session_end":
        this.#endReason = effect.reason;
        this.#turnStore.persistSessionEnd(effect.reason, this.#clock.wallNow());
        return;

      case "log":
        this.#log[effect.level](
          {
            event: effect.event,
            ...(effect.turnId !== undefined ? { turnId: effect.turnId } : {}),
            ...(effect.details ?? {}),
          },
          effect.event,
        );
        return;
    }
  }

  private runPrewarm(): void {
    const openOnce = async (): Promise<{
      readonly vad: VadSegmenter;
      readonly stt: SttSession;
      readonly tts: TtsSession;
    }> => {
      let vad: VadSegmenter | null = null;
      let stt: SttSession | null = null;
      let tts: TtsSession | null = null;

      try {
        const results = await Promise.all([
          this.#vadAdapter.open().then((s) => {
            vad = s;
            return s;
          }),
          this.#sttAdapter
            .open({ sampleRate: 16000, channels: 1, encoding: "linear16" })
            .then((s) => {
              stt = s;
              return s;
            }),
          this.#ttsAdapter
            .open({ sampleRate: 24000, channels: 1, encoding: "linear16" })
            .then((s) => {
              tts = s;
              return s;
            }),
        ]);
        return { vad: results[0], stt: results[1], tts: results[2] };
      } catch (err) {
        await Promise.allSettled([
          vad ? (vad as VadSegmenter).close() : Promise.resolve(),
          stt ? (stt as SttSession).close() : Promise.resolve(),
          tts ? (tts as TtsSession).close() : Promise.resolve(),
        ]);
        throw err;
      }
    };

    void (async () => {
      let opened: {
        readonly vad: VadSegmenter;
        readonly stt: SttSession;
        readonly tts: TtsSession;
      };
      try {
        opened = await openOnce();
      } catch (firstErr) {
        this.#log.warn({ err: firstErr }, "prewarm_attempt_1_failed");
        if (this.#closed) {
          return;
        }
        try {
          opened = await openOnce();
        } catch (secondErr) {
          if (this.#closed) {
            return;
          }
          const details = toStageErrorDetails(secondErr, "session");
          this.enqueue({
            type: "PREWARM_FAILED",
            at: this.#clock.now(),
            stage: details.stage,
            code: details.code,
            message: details.message,
          });
          return;
        }
      }

      if (this.#closed) {
        await Promise.allSettled([
          opened.vad.close(),
          opened.stt.close(),
          opened.tts.close(),
        ]);
        return;
      }

      this.#vadSession = opened.vad;
      this.#sttSession = opened.stt;
      this.#ttsSession = opened.tts;
      this.startSttReader(opened.stt);
      this.scheduleWsPing();
      this.enqueue({ type: "PREWARM_DONE", at: this.#clock.now() });
    })();
  }

  private scheduleWsPing(): void {
    if (this.#closed) {
      return;
    }
    this.#cancelPing = this.#scheduler.schedule(WS_PING_INTERVAL_MS, () => {
      this.#cancelPing = null;
      if (this.#closed) {
        return;
      }
      this.#lastPingSentAt = this.#clock.now();
      this.#transport.ping?.();
      this.scheduleWsPing();
    });
  }

  private startSttReader(stt: SttSession): void {
    void (async () => {
      try {
        for await (const ev of stt.events) {
          if (this.#closed) {
            this.#log.debug({ sttEvent: ev.type }, "late_stt_event_dropped");
            return;
          }
          this.handleSttEvent(ev);
        }
      } catch (err) {
        if (!this.#closed) {
          const details = toStageErrorDetails(err, "stt");
          this.enqueue({
            type: "STT_DROP",
            at: this.#clock.now(),
            code: details.code,
            message: details.message,
          });
        }
      }
    })();
  }

  private handleSttEvent(ev: SttEvent): void {
    const at = this.#clock.now();
    switch (ev.type) {
      case "partial":
        this.enqueue({
          type: "STT_PARTIAL",
          at,
          turnId: ev.turnId,
          text: ev.text,
        });
        return;
      case "final":
        if (ev.fromFinalize) {
          this.#turnTimer.recordSttFinal(ev.turnId, at);
        }
        this.enqueue({
          type: "STT_FINAL",
          at,
          turnId: ev.turnId,
          text: ev.text,
          fromFinalize: ev.fromFinalize,
        });
        return;
      case "error": {
        const turnId = this.#state.captureTurnId ?? undefined;
        this.enqueue({
          type: "STAGE_ERROR",
          at,
          ...(turnId !== undefined ? { turnId } : {}),
          stage: "stt",
          code: ev.error.code,
          message: ev.error.message,
          recoverable: ev.error.retryable,
        });
        return;
      }
    }
  }

  private runFeedVad(micSeq: number, at: number): void {
    const frame = this.#micFrames.get(micSeq);
    const vad = this.#vadSession;
    if (!frame || !vad) {
      return;
    }
    try {
      const result = vad.feedFrame(frame, micSeq);
      if (result instanceof Promise) {
        void result.then(
          (events) => this.emitVadEvents(events, at),
          (err) => this.emitStageError("vad", err),
        );
      } else {
        this.emitVadEvents(result, at);
      }
    } catch (err) {
      this.emitStageError("vad", err);
    }
  }

  private emitVadEvents(
    events: readonly import("../adapters/types.js").VadSegmentEvent[],
    at: number,
  ): void {
    if (this.#closed) {
      if (events.length > 0) {
        this.#log.debug({ count: events.length }, "late_vad_events_dropped");
      }
      return;
    }
    for (const ev of events) {
      if (ev.type === "speech_confirm") {
        this.enqueue({ type: "VAD_SPEECH_CONFIRM", at });
      } else {
        const turnId = this.#state.captureTurnId;
        if (turnId !== null) {
          this.enqueue({
            type: "VAD_END",
            at,
            turnId,
            t0Seq: ev.t0Seq,
            vadEndMs: ev.vadEndMs,
          });
        }
      }
    }
  }

  private runSttFinalize(turnId: number): void {
    if (!this.#sttSession) {
      return;
    }
    try {
      const promise = this.#sttSession.finalize(turnId);
      void promise.catch((err) => {
        if (!this.#closed) {
          this.emitStageError("stt", err, { turnId });
        }
      });
    } catch (err) {
      this.emitStageError("stt", err, { turnId });
    }
  }

  private getOrCreateAbortController(turnId: number, reqGen: number): AbortController {
    const key = makeRequestKey(turnId, reqGen);
    let ac = this.#abortControllers.get(key);
    if (!ac) {
      ac = new AbortController();
      this.#abortControllers.set(key, ac);
    }
    return ac;
  }

  private abortTurnRequests(turnId: number): void {
    const prefix = `${turnId}:`;
    for (const [key, ac] of this.#abortControllers) {
      if (key.startsWith(prefix)) {
        ac.abort();
        this.#abortControllers.delete(key);
      }
    }
    for (const key of this.#pendingReplyTexts.keys()) {
      if (key.startsWith(prefix)) {
        this.#pendingReplyTexts.delete(key);
      }
    }
    for (const key of this.#pendingTtsDone.keys()) {
      if (key.startsWith(prefix)) {
        this.#pendingTtsDone.delete(key);
      }
    }
    this.#activeReplyKeyByTurn.delete(turnId);
  }

  private abortAllControllers(): void {
    for (const ac of this.#abortControllers.values()) {
      ac.abort();
    }
    this.#abortControllers.clear();
  }

  private buildLlmMessages(turnId: number): readonly LlmMessage[] {
    const history = this.#turnStore.getLlmHistory();
    const messages: LlmMessage[] = [
      { role: "system", content: this.#systemPrompt },
      ...history,
      { role: "user", content: this.#state.turnUserText },
    ];
    const toolCtx = this.#toolContexts.get(turnId);
    if (toolCtx) {
      messages.push(...toolCtx.messages);
    }
    return messages;
  }

  private runStartLlm(turnId: number, reqGen: number, modelIndex: number): void {
    const adapter =
      this.#llmAdapters[modelIndex] ?? this.#llmAdapters[0];
    if (!adapter) {
      this.emitStageError("llm", new Error("No LLM adapter configured"), {
        turnId,
        reqGen,
        preFirstToken: true,
      });
      return;
    }

    const ac = this.getOrCreateAbortController(turnId, reqGen);
    const toolCtx = this.#toolContexts.get(turnId);
    const isFollowUp = toolCtx?.hasFollowUp === true;
    const messages = this.buildLlmMessages(turnId);
    this.#turnTimer.recordLlmProvider(
      turnId,
      `${adapter.name}:${adapter.model}`,
    );

    let receivedToken = false;
    void (async () => {
      try {
        let contentText = "";
        const toolCalls: Array<{
          readonly id: string;
          readonly name: string;
          readonly argumentsJson: string;
        }> = [];

        const iterable = adapter.stream(
          messages,
          this.#toolExecutor.definitions,
          ac.signal,
        );

        for await (const ev of iterable) {
          if (this.#closed || ac.signal.aborted) {
            return;
          }
          if (ev.type === "token") {
            receivedToken = true;
            contentText += ev.text;
          } else if (ev.type === "tool_call") {
            toolCalls.push({
              id: ev.id,
              name: ev.name,
              argumentsJson: ev.argumentsJson,
            });
          } else if (ev.type === "done" && ev.finishReason === "abort") {
            return;
          }
        }

        if (this.#closed || ac.signal.aborted) {
          return;
        }

        const now = this.#clock.now();
        if (toolCalls.length > 0) {
          const ctx: TurnToolContext = toolCtx ?? {
            messages: [],
            pendingCalls: new Map(),
            resultsByCallId: new Map(),
            preToolText: contentText,
            lastAssistantCalls: [],
            hasFollowUp: false,
          };
          ctx.preToolText = contentText;
          ctx.lastAssistantCalls = toolCalls;
          for (const tc of toolCalls) {
            ctx.pendingCalls.set(tc.id, {
              callId: tc.id,
              name: tc.name,
              argumentsJson: tc.argumentsJson,
            });
          }
          ctx.messages.push({
            role: "assistant",
            content: contentText.length > 0 ? contentText : null,
            tool_calls: toolCalls,
          });
          this.#toolContexts.set(turnId, ctx);

          this.#turnTimer.recordLlmToolCall(turnId, now, isFollowUp);
          this.enqueue({
            type: "LLM_TOOL_CALL",
            at: now,
            turnId,
            reqGen,
            calls: toolCalls.map((c) => ({ callId: c.id, name: c.name })),
            preToolText: contentText,
          });
          return;
        }

        if (contentText.trim().length > 0) {
          const key = makeRequestKey(turnId, reqGen);
          this.#pendingReplyTexts.set(key, contentText);
          this.#turnTimer.recordLlmFirstToken(turnId, now, isFollowUp);
          this.enqueue({ type: "LLM_FIRST_TOKEN", at: now, turnId, reqGen });
          return;
        }

        this.enqueue({
          type: "LLM_DONE",
          at: now,
          turnId,
          reqGen,
          speakableChars: 0,
          hasToolCall: false,
        });
      } catch (err) {
        if (this.#closed || ac.signal.aborted) {
          return;
        }
        this.emitStageError("llm", err, {
          turnId,
          reqGen,
          preFirstToken: !receivedToken,
        });
      }
    })();
  }

  private runStreamLlmTokens(turnId: number, reqGen: number): void {
    const key = makeRequestKey(turnId, reqGen);
    const text = this.#pendingReplyTexts.get(key) ?? "";
    this.#pendingReplyTexts.delete(key);

    const tts = this.#ttsSession;
    if (!tts) {
      this.emitStageError("tts", new Error("TTS session not open"), {
        turnId,
        reqGen,
      });
      return;
    }

    const now = this.#clock.now();
    this.enqueue({
      type: "AGENT_SENTENCE",
      at: now,
      turnId,
      reqGen,
      idx: 0,
      text,
    });

    const ac = this.getOrCreateAbortController(turnId, reqGen);
    this.#activeReplyKeyByTurn.set(turnId, key);

    let ttsTurn;
    try {
      this.#turnTimer.recordFirstSentenceToTts(turnId, now);
      this.#turnTimer.recordFirstFlushSent(turnId, now);
      ttsTurn = tts.startTurn(turnId, ac.signal);
      ttsTurn.push(text);
      ttsTurn.end();
    } catch (err) {
      this.emitStageError("tts", err, { turnId, reqGen });
      return;
    }

    this.enqueue({ type: "TTS_FIRST_FLUSH", at: now, turnId, reqGen });
    this.enqueue({
      type: "LLM_DONE",
      at: now,
      turnId,
      reqGen,
      speakableChars: text.length,
      hasToolCall: false,
    });

    void (async () => {
      let totalReplyBytes = 0;
      try {
        for await (const chunk of ttsTurn.audio) {
          if (this.#closed || ac.signal.aborted) {
            return;
          }
          const chunkAt = this.#clock.now();
          if (chunk.type === "audio" && chunk.pcm24k) {
            totalReplyBytes += chunk.pcm24k.byteLength;
            this.enqueue({
              type: "TTS_AUDIO_CHUNK",
              at: chunkAt,
              turnId,
              reqGen,
              segment: "reply",
            });
            this.#audioSink.enqueuePcm(turnId, "reply", chunk.pcm24k);
          } else if (chunk.type === "flushed") {
            this.enqueue({
              type: "TTS_FLUSHED",
              at: chunkAt,
              turnId,
              reqGen,
              segment: "reply",
              sentenceIdx: 0,
              audioMs: totalReplyBytes / PCM_BYTES_PER_MS,
            });
          }
        }
        if (this.#closed || ac.signal.aborted) {
          return;
        }
        const doneAt = this.#clock.now();
        if (this.#replyFirstSent.has(key)) {
          this.enqueue({
            type: "TTS_DONE",
            at: doneAt,
            turnId,
            reqGen,
            totalBytes: totalReplyBytes,
          });
        } else {
          this.#pendingTtsDone.set(key, totalReplyBytes);
        }
      } catch (err) {
        if (!this.#closed && !ac.signal.aborted) {
          this.emitStageError("tts", err, { turnId, reqGen });
        }
      }
    })();
  }

  private runAckTts(turnId: number, reqGen: number, text: string): void {
    const tts = this.#ttsSession;
    if (!tts) {
      this.emitStageError("tts", new Error("TTS session not open"), {
        turnId,
        reqGen,
      });
      return;
    }
    const ac = this.getOrCreateAbortController(turnId, reqGen);
    let ttsTurn;
    try {
      ttsTurn = tts.startTurn(turnId, ac.signal);
      ttsTurn.push(text);
      ttsTurn.end();
    } catch (err) {
      this.emitStageError("tts", err, { turnId, reqGen });
      return;
    }

    void (async () => {
      let ackBytes = 0;
      try {
        for await (const chunk of ttsTurn.audio) {
          if (this.#closed || ac.signal.aborted) {
            return;
          }
          const chunkAt = this.#clock.now();
          if (chunk.type === "audio" && chunk.pcm24k) {
            ackBytes += chunk.pcm24k.byteLength;
            this.enqueue({
              type: "TTS_AUDIO_CHUNK",
              at: chunkAt,
              turnId,
              reqGen,
              segment: "ack",
            });
            this.#audioSink.enqueuePcm(turnId, "ack", chunk.pcm24k);
          } else if (chunk.type === "flushed") {
            this.enqueue({
              type: "TTS_FLUSHED",
              at: chunkAt,
              turnId,
              reqGen,
              segment: "ack",
              sentenceIdx: 0,
              audioMs: ackBytes / PCM_BYTES_PER_MS,
            });
          }
        }
      } catch (err) {
        if (!this.#closed && !ac.signal.aborted) {
          this.emitStageError("tts", err, { turnId, reqGen });
        }
      }
    })();
  }

  private runTools(
    turnId: number,
    reqGen: number,
    calls: readonly ToolCallRef[],
  ): void {
    const ac = this.getOrCreateAbortController(turnId, reqGen);
    const ctx = this.#toolContexts.get(turnId);

    for (const call of calls) {
      const callStart = this.#clock.now();
      const argsJson = ctx?.pendingCalls.get(call.callId)?.argumentsJson ?? "{}";

      void (async () => {
        let ok = true;
        let resultPayload: unknown;
        try {
          resultPayload = await this.#toolExecutor.execute(call.name, argsJson, {
            sessionId: this.#sessionId,
            timezone: this.#state.timezone || "UTC",
            signal: ac.signal,
          });
        } catch (err) {
          if (this.#closed || ac.signal.aborted) {
            return;
          }
          ok = false;
          const message = err instanceof Error ? err.message : String(err);
          resultPayload = { error: message };
        }

        if (this.#closed || ac.signal.aborted) {
          return;
        }

        const doneAt = this.#clock.now();
        const resultJson = JSON.stringify(resultPayload);
        if (ctx) {
          ctx.resultsByCallId.set(call.callId, {
            name: call.name,
            json: resultJson,
          });
          ctx.messages.push({
            role: "tool",
            tool_call_id: call.callId,
            content: resultJson,
          });
          ctx.hasFollowUp = true;
        }
        this.#turnTimer.recordToolComplete(turnId, doneAt);
        this.enqueue({
          type: "TOOL_RESULT",
          at: doneAt,
          turnId,
          reqGen,
          callId: call.callId,
          name: call.name,
          ok,
          durationMs: Math.max(0, doneAt - callStart),
        });
      })();
    }
  }

  private runFailPendingTools(
    turnId: number,
    callIds: readonly string[],
    error: string,
  ): void {
    const ctx = this.#toolContexts.get(turnId);
    const errorJson = JSON.stringify({ error });
    const now = this.#clock.now();
    const wallNow = this.#clock.wallNow();

    for (const callId of callIds) {
      const pending = ctx?.pendingCalls.get(callId);
      const name = pending?.name ?? "unknown";
      this.#transport.sendJson({
        type: "tool_status",
        turn_id: turnId,
        name,
        phase: "failed",
      });
      this.#turnStore.enqueueToolCall({
        turnId,
        callId,
        name,
        argsJson: pending?.argumentsJson ?? "{}",
        resultJson: errorJson,
        ok: false,
        durationMs: this.#config.toolMs,
        createdAt: wallNow,
      });
      if (ctx) {
        ctx.resultsByCallId.set(callId, { name, json: errorJson });
        ctx.messages.push({
          role: "tool",
          tool_call_id: callId,
          content: errorJson,
        });
        ctx.hasFollowUp = true;
      }
    }
    this.#turnTimer.recordToolComplete(turnId, now);
  }

  private emitStageError(
    defaultStage: PipelineStage,
    err: unknown,
    ids?: {
      readonly turnId?: number | undefined;
      readonly reqGen?: number | undefined;
      readonly preFirstToken?: boolean | undefined;
    },
  ): void {
    const details = toStageErrorDetails(err, defaultStage);
    const at = this.#clock.now();

    if (
      details.stage === "llm" ||
      details.stage === "tool" ||
      details.stage === "tts"
    ) {
      const turnId = ids?.turnId ?? this.#state.activeTurnId;
      const reqGen = ids?.reqGen ?? this.#state.reqGen;
      if (turnId === null) {
        return;
      }
      this.enqueue({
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
      const turnId = ids?.turnId ?? this.#state.captureTurnId ?? undefined;
      this.enqueue({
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

    this.enqueue({
      type: "STAGE_ERROR",
      at,
      stage: details.stage,
      code: details.code,
      message: details.message,
      recoverable: details.recoverable,
    });
  }

  private closeProviders(): void {
    if (this.#providersClosed) {
      return;
    }
    this.#providersClosed = true;
    const vad = this.#vadSession;
    const stt = this.#sttSession;
    const tts = this.#ttsSession;
    this.#vadSession = null;
    this.#sttSession = null;
    this.#ttsSession = null;

    if (vad) {
      void vad.close().catch(() => {});
    }
    if (stt) {
      void stt.close().catch(() => {});
    }
    if (tts) {
      void tts.close().catch(() => {});
    }
  }
}
