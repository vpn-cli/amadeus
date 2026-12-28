import type { ClientLatencySource, EndReason } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import type { LlmMessage } from "../adapters/types.js";
import type {
  StoredError,
  StoredTurnMetrics,
  TurnStore,
} from "../runtime/turn-store.js";
import type { UsageDelta } from "../usage/types.js";
import type { TurnMarks, TurnTimer } from "./turn-timer.js";

/** End reason of a call trace: a session end reason, or a server shutdown. */
export type CallEndReason = EndReason | "server_shutdown";

/** The facts of one stored tool call that a trace may hold (no arguments, no result). */
export interface TraceToolCall {
  readonly turnId: number;
  readonly callId: string;
  readonly name: string;
  readonly ok: boolean;
  readonly durationMs: number;
}

/**
 * Receives the persisted facts of one call (P2 traces). The OpenTelemetry call tracer
 * implements it. This file has no OpenTelemetry import.
 */
export interface CallTraceSink {
  startCall(): void;
  recordToolCall(call: TraceToolCall): void;
  recordTurn(
    metrics: StoredTurnMetrics,
    marks: TurnMarks | undefined,
    options: { readonly excludeFromHistory: boolean },
  ): void;
  recordError(error: StoredError): void;
  endCall(reason: CallEndReason): void;
}

export interface TracingTurnStoreOptions {
  readonly inner: TurnStore;
  readonly sink: CallTraceSink;
  readonly turnTimer: Pick<TurnTimer, "getMarks">;
  readonly log: Pick<FastifyBaseLogger, "warn">;
}

/**
 * TurnStore decorator: writes to the inner store first, then sends the same facts to a
 * CallTraceSink. A sink error is logged as `trace_record_failed` and never thrown, so a
 * trace problem cannot break a store write or a turn.
 */
export class TracingTurnStore implements TurnStore {
  readonly #inner: TurnStore;
  readonly #sink: CallTraceSink;
  readonly #turnTimer: Pick<TurnTimer, "getMarks">;
  readonly #log: Pick<FastifyBaseLogger, "warn">;

  constructor(options: TracingTurnStoreOptions) {
    this.#inner = options.inner;
    this.#sink = options.sink;
    this.#turnTimer = options.turnTimer;
    this.#log = options.log;
  }

  #record(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.#log.warn({ err }, "trace_record_failed");
    }
  }

  createSession(params: {
    readonly timezone: string;
    readonly startedAt: number;
  }): void {
    this.#inner.createSession?.(params);
    this.#record(() => this.#sink.startCall());
  }

  upsertUserTurn(turnId: number, text: string, createdAt: number): void {
    this.#inner.upsertUserTurn(turnId, text, createdAt);
  }

  commitAgentTurn(params: Parameters<TurnStore["commitAgentTurn"]>[0]): void {
    this.#inner.commitAgentTurn(params);
  }

  storeClipTurn(params: Parameters<TurnStore["storeClipTurn"]>[0]): void {
    this.#inner.storeClipTurn(params);
  }

  enqueueToolCall(params: Parameters<TurnStore["enqueueToolCall"]>[0]): void {
    this.#inner.enqueueToolCall(params);
    this.#record(() =>
      this.#sink.recordToolCall({
        turnId: params.turnId,
        callId: params.callId,
        name: params.name,
        ok: params.ok,
        durationMs: params.durationMs,
      }),
    );
  }

  flushTurnMetrics(
    metrics: StoredTurnMetrics,
    options?: { readonly excludeFromHistory?: boolean },
  ): void {
    this.#inner.flushTurnMetrics(metrics, options);
    this.#record(() =>
      this.#sink.recordTurn(metrics, this.#turnTimer.getMarks(metrics.turn_id), {
        excludeFromHistory: options?.excludeFromHistory === true,
      }),
    );
  }

  updateClientLatency(
    turnId: number,
    totalClientMs: number,
    clientLatencySource: ClientLatencySource,
  ): void {
    this.#inner.updateClientLatency(turnId, totalClientMs, clientLatencySource);
  }

  persistError(error: StoredError): void {
    this.#inner.persistError(error);
    this.#record(() => this.#sink.recordError(error));
  }

  persistSessionEnd(reason: EndReason, at: number): void {
    this.#inner.persistSessionEnd(reason, at);
    this.#record(() => this.#sink.endCall(reason));
  }

  getLlmHistory(maxTokens?: number): readonly LlmMessage[] {
    return this.#inner.getLlmHistory(maxTokens);
  }

  getHeardHistory(maxTokens?: number): readonly LlmMessage[] {
    return this.#inner.getHeardHistory(maxTokens);
  }

  /** Sends the delta to the inner store only. The trace sink gets no usage. */
  addUsage(delta: UsageDelta): void {
    this.#inner.addUsage(delta);
  }
}
