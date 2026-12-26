import type { ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { WebSocket, type RawData } from "ws";
import type {
  AdapterSelection,
  AgentAdaptersBundle,
} from "../adapters/factory.js";
import { ToneClipSource } from "../adapters/fakes/clip-source.js";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import type { TurnRepository } from "../db/repo.js";
import {
  DbTurnStore,
  buildSessionConfigSnapshot,
} from "../db/turn-store.js";
import {
  TracingTurnStore,
  type CallTraceSink,
} from "../metrics/tracing-turn-store.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import type { CallRecordPort } from "../record/call-recorder.js";
import { SystemClock, type Clock } from "../runtime/clock.js";
import { SessionRuntime, type SessionTransport } from "../runtime/session-runtime.js";
import { NodeTimerScheduler, type TimerScheduler } from "../runtime/timers.js";
import { InMemoryTurnStore, type TurnStore } from "../runtime/turn-store.js";
import type { SessionStore } from "../session-store.js";
import { DEFAULT_SESSION_CONFIG } from "../session/config.js";
import type { SessionConfig } from "../session/types.js";
import { rawDataToUint8Array } from "../ws/raw-data.js";
import {
  claimVoiceWsSession,
  closeWs,
  makeWsErrorEvent,
  parseClientWsJson,
  sendWsJsonAndClose,
} from "../ws/validation.js";

export type { AgentAdaptersBundle };

export type InspectableTurnStore = InMemoryTurnStore | DbTurnStore;

export interface AgentSessionHandle {
  readonly sessionId: string;
  readonly runtime: SessionRuntime;
  readonly turnStore: InspectableTurnStore;
  readonly turnRepository?: TurnRepository;
  readonly turnTimer: TurnTimer;
  readonly scheduler: TimerScheduler;
  readonly adapters: AgentAdaptersBundle;
}

export interface AgentHandlerOptions {
  readonly sessionConfig?: Partial<SessionConfig>;
  readonly env?: Record<string, string | undefined>;
  readonly turnRepository?: TurnRepository;
  readonly adapterSelection?: AdapterSelection;
  readonly ttsVoice?: string;
  readonly createClock?: () => Clock;
  readonly createScheduler?: (clock: Clock) => TimerScheduler;
  readonly createAdapters?: (ctx: {
    readonly sessionId: string;
    readonly clock: Clock;
    readonly scheduler: TimerScheduler;
    readonly config: SessionConfig;
    readonly onTtsFlushWarning?: (at: number) => void;
  }) => AgentAdaptersBundle;
  readonly onSessionCreated?: (handle: AgentSessionHandle) => void;
  /** Set only when trace export is on (P2 traces). Unset: no trace object is made. */
  readonly createCallTrace?: (ctx: {
    readonly sessionId: string;
    readonly clock: Clock;
  }) => CallTraceSink;
  /**
   * Set only when the call record is on. The handler calls it one time for each call.
   * Unset: no recorder is made.
   */
  readonly createCallRecorder?: (ctx: { readonly sessionId: string }) => CallRecordPort;
  /** Called once when the WebSocket of the call closes, after the runtime handled the close. */
  readonly onCallEnded?: (info: { readonly sessionId: string }) => void;
}

function createDefaultFakeAdapters(ctx: {
  readonly scheduler: TimerScheduler;
  readonly config: SessionConfig;
}): AgentAdaptersBundle {
  return {
    vadAdapter: new FakeVadAdapter({ labels: [] }),
    sttAdapter: new FakeSttAdapter({
      scheduler: ctx.scheduler,
      defaultText: "Hello.",
    }),
    llmAdapters: [new FakeLlmAdapter({ scheduler: ctx.scheduler })],
    ttsAdapter: new FakeTtsAdapter({ scheduler: ctx.scheduler }),
    toolExecutor: new FakeToolExecutor({ scheduler: ctx.scheduler }),
    clipSource: new ToneClipSource(ctx.config.clips),
  };
}

/**
 * Handles a /ws/voice connection in agent mode wired to SessionRuntime.
 */
export function handleAgentVoiceConnection(
  socket: WebSocket,
  sessionId: string | undefined,
  sessions: SessionStore,
  log: FastifyBaseLogger,
  options: AgentHandlerOptions = {},
): void {
  if (!claimVoiceWsSession(socket, sessionId, sessions)) {
    return;
  }

  const config: SessionConfig = {
    ...DEFAULT_SESSION_CONFIG,
    ...options.sessionConfig,
  };
  const clock = options.createClock ? options.createClock() : new SystemClock();
  const scheduler = options.createScheduler
    ? options.createScheduler(clock)
    : new NodeTimerScheduler();
  const turnTimer = new TurnTimer();
  const runtimeRef: { current?: SessionRuntime } = {};
  const adapters = options.createAdapters
    ? options.createAdapters({
        sessionId,
        clock,
        scheduler,
        config,
        onTtsFlushWarning: (at) =>
          runtimeRef.current?.enqueue({ type: "TTS_FLUSH_WARNING", at }),
      })
    : createDefaultFakeAdapters({ scheduler, config });

  const turnStore: InspectableTurnStore = options.turnRepository
    ? new DbTurnStore({
        sessionId,
        repository: options.turnRepository,
        sessionConfig: buildSessionConfigSnapshot({
          mode: "agent",
          config,
          ...(options.adapterSelection !== undefined
            ? { selection: options.adapterSelection }
            : {}),
          ...(options.ttsVoice !== undefined
            ? { ttsVoice: options.ttsVoice }
            : {}),
          adapters,
        }),
        logger: log,
        clock,
      })
    : new InMemoryTurnStore();
  const runtimeTurnStore: TurnStore = options.createCallTrace
    ? new TracingTurnStore({
        inner: turnStore,
        sink: options.createCallTrace({ sessionId, clock }),
        turnTimer,
        log,
      })
    : turnStore;

  let callRecord: CallRecordPort | undefined;
  if (options.createCallRecorder) {
    try {
      callRecord = options.createCallRecorder({ sessionId });
    } catch (err) {
      // The call continues with no record.
      log.error({ err, sessionId }, "call_record_create_failed");
    }
  }

  let pendingSends = 0;
  let pendingClose: { readonly code: number; readonly reason: string } | null =
    null;
  let closing = false;

  const transport: SessionTransport = {
    sendJson(event: ServerJsonEvent): void {
      if (socket.readyState !== WebSocket.OPEN) {
        return;
      }
      pendingSends += 1;
      socket.send(JSON.stringify(event), () => {
        pendingSends -= 1;
        if (pendingClose && pendingSends === 0) {
          const target = pendingClose;
          pendingClose = null;
          closeWs(socket, target.code, target.reason);
        }
      });
    },
    sendBinary(frame: Uint8Array): void {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(frame, { binary: true });
      }
    },
    close(code: number, reason: string): void {
      closing = true;
      if (pendingSends === 0) {
        closeWs(socket, code, reason);
      } else {
        pendingClose = { code, reason };
      }
    },
    ping(): void {
      if (socket.readyState === WebSocket.OPEN) {
        socket.ping();
      }
    },
    getBufferedAmount(): number {
      return socket.bufferedAmount;
    },
  };

  const runtime = new SessionRuntime({
    sessionId,
    config,
    clock,
    scheduler,
    logger: log,
    vadAdapter: adapters.vadAdapter,
    sttAdapter: adapters.sttAdapter,
    llmAdapters: adapters.llmAdapters,
    ttsAdapter: adapters.ttsAdapter,
    toolExecutor: adapters.toolExecutor,
    clipSource: adapters.clipSource ?? new ToneClipSource(config.clips),
    ...(adapters.systemPrompt !== undefined
      ? { systemPrompt: adapters.systemPrompt }
      : {}),
    turnStore: runtimeTurnStore,
    turnTimer,
    transport,
    ...(callRecord !== undefined ? { callRecord } : {}),
    ...(adapters.agentErrorClip !== undefined
      ? { agentErrorClip: adapters.agentErrorClip }
      : {}),
    // The end-of-turn policy with a turn detector. Not set: the fixed wait of the VAD.
    ...(adapters.turnDetection !== undefined
      ? { turnDetection: adapters.turnDetection }
      : {}),
    // The request layout of the prompt version (G31). Not set: the layout of voice-v3.3.
    ...(adapters.contextPlacement !== undefined
      ? { contextPlacement: adapters.contextPlacement }
      : {}),
    ...(adapters.historyTokenCap !== undefined
      ? { historyTokenCap: adapters.historyTokenCap }
      : {}),
  });
  runtimeRef.current = runtime;

  options.onSessionCreated?.({
    sessionId,
    runtime,
    turnStore,
    ...(options.turnRepository !== undefined
      ? { turnRepository: options.turnRepository }
      : {}),
    turnTimer,
    scheduler,
    adapters,
  });

  socket.on("pong", () => {
    runtime.handlePong();
  });

  socket.on("close", () => {
    runtime.handleWsClose();
    sessions.release(sessionId);
    try {
      options.onCallEnded?.({ sessionId });
    } catch (err) {
      log.warn({ err, sessionId }, "on_call_ended_failed");
    }
  });

  socket.on("error", (err) => {
    log.warn({ err, sessionId }, "WebSocket error on /ws/voice");
  });

  socket.on("message", (data: RawData, isBinary: boolean) => {
    if (closing || runtime.isClosed) {
      return;
    }

    if (isBinary) {
      runtime.handleMicFrame(rawDataToUint8Array(data));
      return;
    }

    const parsed = parseClientWsJson(data);
    if (!parsed.ok) {
      closing = true;
      runtimeTurnStore.persistError({
        turnId: null,
        stage: "protocol",
        code: "bad_message",
        message: parsed.message,
        recoverable: false,
        at: clock.wallNow(),
      });
      runtimeTurnStore.persistSessionEnd("protocol_error", clock.wallNow());
      runtime.close();
      sendWsJsonAndClose(
        socket,
        makeWsErrorEvent("bad_message", "protocol", parsed.message),
        1002,
        "bad_message",
      );
      return;
    }

    const event = parsed.event;
    switch (event.type) {
      case "session_start":
        runtime.startSession(event.timezone, event.protocol_version);
        return;
      case "playback_done":
        runtime.handlePlaybackDone(event.turn_id, event.played_ms);
        return;
      case "interrupt":
        runtime.handleInterrupt(
          event.turn_id,
          event.played_ms,
          event.detect_to_stop_ms,
        );
        return;
      case "resume":
        runtime.handleResume(event.turn_id, event.played_ms, event.paused_ms);
        return;
      case "client_turn_metrics":
        runtime.handleClientTurnMetrics(
          event.turn_id,
          event.total_client_ms,
          event.client_latency_source,
        );
        return;
      case "end_call":
        runtime.handleEndCall();
        return;
    }
  });
}

export type { TurnStore };
