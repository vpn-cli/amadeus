import type {
  ClientLatencySource,
  EndReason,
  SessionMode,
} from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import type { AdapterSelection, AgentAdaptersBundle } from "../adapters/factory.js";
import type { LlmMessage } from "../adapters/types.js";
import type { ContinuedReply } from "../session/types.js";
import type { Clock } from "../runtime/clock.js";
import { DEFAULT_PROMPT_VERSION } from "../runtime/executors/context.js";
import {
  InMemoryTurnStore,
  type StoredError,
  type StoredSessionEnd,
  type StoredToolCall,
  type StoredTurn,
  type StoredTurnMetrics,
  type TurnStore,
} from "../runtime/turn-store.js";
import type { SessionConfig } from "../session/types.js";
import { TOOL_SCHEMA_VERSION, toolSchemaVersionOf } from "../tools/registry.js";
import { UsageAccumulator } from "../usage/accumulator.js";
import type { TurnUsageRow, UsageDelta } from "../usage/types.js";
import { DEFAULT_SEGMENTER_CONFIG } from "../vad/segmenter.js";
import type {
  FlushTurnInput,
  RepoAgentTurnInput,
  RepoToolCallInput,
  RepoUserTurnInput,
  TurnRepository,
} from "./repo.js";

export interface SessionConfigSnapshotInput {
  readonly mode: SessionMode;
  readonly config: SessionConfig;
  readonly selection?: AdapterSelection;
  readonly ttsVoice?: string;
  readonly adapters?: AgentAdaptersBundle;
}

/**
 * Builds the DESIGN §8.1 config_json payload for a persisted session.
 */
export function buildSessionConfigSnapshot(
  input: SessionConfigSnapshotInput,
): Record<string, unknown> {
  const { mode, config, selection, ttsVoice, adapters } = input;

  return {
    mode,
    providers: {
      vad: selection?.vad ?? adapters?.vadAdapter.name ?? "unknown",
      stt: selection?.stt ?? adapters?.sttAdapter.name ?? "unknown",
      llm: {
        provider:
          selection?.llm ?? adapters?.llmAdapters[0]?.name ?? "unknown",
        models: config.llmModels,
      },
      tts: {
        provider: selection?.tts ?? adapters?.ttsAdapter.name ?? "unknown",
        voice:
          selection !== undefined
            ? selection.tts === "deepgram"
              ? (ttsVoice ?? null)
              : null
            : null,
      },
    },
    prompt_version: adapters?.promptVersion ?? DEFAULT_PROMPT_VERSION,
    tool_schema_version:
      adapters !== undefined
        ? toolSchemaVersionOf(adapters.toolExecutor.definitions)
        : TOOL_SCHEMA_VERSION,
    vad: DEFAULT_SEGMENTER_CONFIG,
    timeouts: {
      sttFinalMs: config.sttFinalMs,
      llmFirstTokenMs: config.llmFirstTokenMs,
      llmBudgetMs: config.llmBudgetMs,
      toolMs: config.toolMs,
      ttsFirstAudioMs: config.ttsFirstAudioMs,
      ttsStallMs: config.ttsStallMs,
      ackEndGraceMs: config.ackEndGraceMs,
      goodbyeCloseGraceMs: config.goodbyeCloseGraceMs,
      closeGraceMs: config.closeGraceMs,
      continueReplyMs: config.continueReplyMs,
      silenceMs: config.silenceMs,
      maxCallMs: config.maxCallMs,
      micStallMs: config.micStallMs,
    },
  };
}

export interface DbTurnStoreOptions {
  readonly sessionId: string;
  readonly repository: TurnRepository;
  readonly sessionConfig: Record<string, unknown>;
  readonly logger: Pick<FastifyBaseLogger, "debug" | "error">;
  readonly clock: Clock;
  readonly memory?: InMemoryTurnStore;
}

/**
 * Per-session TurnStore that maintains in-memory LLM history and flushes
 * each turn atomically to SQLite off the audio frame path.
 */
export class DbTurnStore implements TurnStore {
  readonly #sessionId: string;
  readonly #repo: TurnRepository;
  readonly #sessionConfig: Record<string, unknown>;
  readonly #log: Pick<FastifyBaseLogger, "debug" | "error">;
  readonly #clock: Clock;
  readonly #memory: InMemoryTurnStore;

  #sessionCreated = false;
  readonly #pendingUserTurns = new Map<number, RepoUserTurnInput>();
  readonly #pendingAgentTurns = new Map<number, RepoAgentTurnInput>();
  readonly #pendingToolCalls = new Map<number, RepoToolCallInput[]>();
  readonly #pendingErrors: StoredError[] = [];
  /** Usage counts that are not written to SQLite yet. */
  readonly #pendingUsage = new UsageAccumulator();
  readonly #openTurnIds = new Set<number>();
  readonly #flushedTurnIds = new Set<number>();
  readonly #pendingClientLatency = new Map<
    number,
    {
      readonly totalClientMs: number;
      readonly clientLatencySource: ClientLatencySource;
    }
  >();

  constructor(options: DbTurnStoreOptions) {
    this.#sessionId = options.sessionId;
    this.#repo = options.repository;
    this.#sessionConfig = options.sessionConfig;
    this.#log = options.logger;
    this.#clock = options.clock;
    this.#memory = options.memory ?? new InMemoryTurnStore();
  }

  get turns(): readonly StoredTurn[] {
    return this.#memory.turns;
  }

  get toolCalls(): readonly StoredToolCall[] {
    return this.#memory.toolCalls;
  }

  get metrics(): readonly StoredTurnMetrics[] {
    return this.#memory.metrics;
  }

  get errors(): readonly StoredError[] {
    return this.#memory.errors;
  }

  get sessionEnd(): StoredSessionEnd | null {
    return this.#memory.sessionEnd;
  }

  /** The usage totals of the call, the same as the in-memory store. */
  get usage(): readonly TurnUsageRow[] {
    return this.#memory.usage;
  }

  createSession(params: {
    readonly timezone: string;
    readonly startedAt: number;
  }): void {
    if (this.#sessionCreated) {
      return;
    }
    try {
      this.#repo.createSession({
        id: this.#sessionId,
        startedAt: params.startedAt,
        timezone: params.timezone,
        config: this.#sessionConfig,
      });
      this.#sessionCreated = true;
    } catch (err) {
      this.#log.error(
        { err, sessionId: this.#sessionId },
        "db_create_session_failed",
      );
    }
  }

  upsertUserTurn(turnId: number, text: string, createdAt: number): void {
    this.#memory.upsertUserTurn(turnId, text, createdAt);
    this.#pendingUserTurns.set(turnId, { turnId, text, createdAt });
    this.#openTurnIds.add(turnId);
  }

  commitAgentTurn(params: {
    readonly turnId: number;
    readonly text: string;
    readonly spokenText?: string | null;
    readonly ackText: string;
    readonly replyText: string;
    readonly playedMs: number;
    readonly interrupted: boolean;
    readonly heardEstimated: boolean;
    readonly createdAt: number;
    readonly continues?: ContinuedReply;
  }): void {
    this.#memory.commitAgentTurn(params);
    this.#pendingAgentTurns.set(params.turnId, {
      turnId: params.turnId,
      text: params.text,
      spokenText: params.spokenText ?? null,
      playedMs: params.playedMs,
      interrupted: params.interrupted,
      heardEstimated: params.heardEstimated,
      createdAt: params.createdAt,
    });
  }

  storeClipTurn(params: {
    readonly turnId: number;
    readonly clip: "fallback" | "goodbye";
    readonly text: string;
    readonly createdAt: number;
  }): void {
    this.#memory.storeClipTurn(params);
    const clipErrors = this.drainErrors(
      (e) => e.turnId === params.turnId || e.turnId === null,
    );
    if (!this.#sessionCreated) {
      return;
    }

    const startMs = this.#clock.now();
    try {
      this.#repo.flushClipTurn(
        this.#sessionId,
        {
          turnId: params.turnId,
          text: params.text,
          createdAt: params.createdAt,
        },
        clipErrors,
      );
      const durationMs = this.#clock.now() - startMs;
      this.#log.debug(
        {
          sessionId: this.#sessionId,
          turnId: params.turnId,
          clip: params.clip,
          durationMs: Number(durationMs.toFixed(3)),
        },
        "clip_db_flush",
      );
    } catch (err) {
      this.#log.error(
        { err, sessionId: this.#sessionId, turnId: params.turnId },
        "db_flush_clip_failed",
      );
    }
  }

  enqueueToolCall(params: {
    readonly turnId: number;
    readonly callId: string;
    readonly name: string;
    readonly argsJson: string;
    readonly resultJson: string;
    readonly ok: boolean;
    readonly durationMs: number;
    readonly createdAt: number;
  }): void {
    this.#memory.enqueueToolCall(params);
    const list = this.#pendingToolCalls.get(params.turnId) ?? [];
    list.push({
      turnId: params.turnId,
      name: params.name,
      argsJson: params.argsJson,
      resultJson: params.resultJson,
      ok: params.ok,
      durationMs: params.durationMs,
      createdAt: params.createdAt,
    });
    this.#pendingToolCalls.set(params.turnId, list);
    this.#openTurnIds.add(params.turnId);
  }

  flushTurnMetrics(
    metrics: StoredTurnMetrics,
    options?: { readonly excludeFromHistory?: boolean },
  ): void {
    const turnId = metrics.turn_id;
    const pendingClient = this.#pendingClientLatency.get(turnId);
    if (pendingClient) {
      this.#pendingClientLatency.delete(turnId);
    }
    const mergedMetrics: StoredTurnMetrics =
      pendingClient && metrics.total_client_ms === null
        ? {
            ...metrics,
            total_client_ms: pendingClient.totalClientMs,
            client_latency_source: pendingClient.clientLatencySource,
          }
        : metrics;

    this.#memory.flushTurnMetrics(mergedMetrics, options);
    this.#openTurnIds.delete(turnId);
    this.#flushedTurnIds.add(turnId);

    const userTurn = this.#pendingUserTurns.get(turnId);
    this.#pendingUserTurns.delete(turnId);
    const agentTurn = this.#pendingAgentTurns.get(turnId);
    this.#pendingAgentTurns.delete(turnId);
    const turnToolCalls = this.#pendingToolCalls.get(turnId) ?? [];
    this.#pendingToolCalls.delete(turnId);
    const turnErrors = this.drainErrors(
      (e) =>
        e.turnId === turnId ||
        e.turnId === null ||
        !this.#openTurnIds.has(e.turnId),
    );
    const turnUsage = this.#pendingUsage.takeTurn(turnId);

    if (!this.#sessionCreated) {
      return;
    }

    const startMs = this.#clock.now();
    try {
      this.#repo.flushTurn({
        sessionId: this.#sessionId,
        ...(userTurn ? { userTurn } : {}),
        ...(agentTurn ? { agentTurn } : {}),
        ...(turnToolCalls.length > 0 ? { toolCalls: turnToolCalls } : {}),
        metrics: mergedMetrics,
        ...(turnErrors.length > 0 ? { errors: turnErrors } : {}),
        ...(turnUsage.length > 0 ? { usage: turnUsage } : {}),
      });
      const durationMs = this.#clock.now() - startMs;
      this.#log.debug(
        {
          sessionId: this.#sessionId,
          turnId,
          outcome: mergedMetrics.outcome,
          durationMs: Number(durationMs.toFixed(3)),
        },
        "turn_db_flush",
      );
    } catch (err) {
      this.#log.error(
        { err, sessionId: this.#sessionId, turnId },
        "db_flush_turn_failed",
      );
    }
  }

  updateClientLatency(
    turnId: number,
    totalClientMs: number,
    clientLatencySource: ClientLatencySource,
  ): void {
    this.#memory.updateClientLatency(turnId, totalClientMs, clientLatencySource);
    if (!this.#flushedTurnIds.has(turnId)) {
      this.#pendingClientLatency.set(turnId, {
        totalClientMs,
        clientLatencySource,
      });
      return;
    }
    if (!this.#sessionCreated) {
      return;
    }
    try {
      this.#repo.updateTurnClientLatency(
        this.#sessionId,
        turnId,
        totalClientMs,
        clientLatencySource,
      );
    } catch (err) {
      this.#log.error(
        { err, sessionId: this.#sessionId, turnId },
        "db_update_client_latency_failed",
      );
    }
  }

  persistError(error: StoredError): void {
    this.#memory.persistError(error);
    this.#pendingErrors.push(error);
  }

  persistSessionEnd(reason: EndReason, at: number): void {
    this.#memory.persistSessionEnd(reason, at);

    const openTurnIds = new Set<number>([
      ...this.#openTurnIds,
      ...this.#pendingUserTurns.keys(),
      ...this.#pendingAgentTurns.keys(),
      ...this.#pendingToolCalls.keys(),
    ]);
    this.#openTurnIds.clear();

    const openTurns: FlushTurnInput[] = [];
    for (const turnId of openTurnIds) {
      const userTurn = this.#pendingUserTurns.get(turnId);
      this.#pendingUserTurns.delete(turnId);
      const agentTurn = this.#pendingAgentTurns.get(turnId);
      this.#pendingAgentTurns.delete(turnId);
      const turnToolCalls = this.#pendingToolCalls.get(turnId) ?? [];
      this.#pendingToolCalls.delete(turnId);
      const pendingClient = this.#pendingClientLatency.get(turnId);
      if (pendingClient) {
        this.#pendingClientLatency.delete(turnId);
      }
      this.#flushedTurnIds.add(turnId);
      const abortedMetrics: StoredTurnMetrics = {
        turn_id: turnId,
        t0_seq: null,
        vad_end_ms: null,
        stt_final_ms: null,
        llm_first_token_ms: null,
        first_sentence_ms: null,
        tool_ms: null,
        first_sentence_start_ms: null,
        tool_start_ms: null,
        ack_audio_ms: null,
        tts_first_audio_ms: null,
        total_ms: null,
        total_client_ms: pendingClient?.totalClientMs ?? null,
        client_latency_source: pendingClient?.clientLatencySource ?? null,
        detect_to_stop_ms: null,
        llm_provider: null,
        outcome: "aborted",
        interrupted: false,
      };
      this.#memory.flushTurnMetrics(abortedMetrics, {
        excludeFromHistory: true,
      });
      openTurns.push({
        sessionId: this.#sessionId,
        ...(userTurn ? { userTurn } : {}),
        ...(agentTurn ? { agentTurn } : {}),
        ...(turnToolCalls.length > 0 ? { toolCalls: turnToolCalls } : {}),
        metrics: abortedMetrics,
      });
    }

    const remainingErrors = this.#pendingErrors.splice(0);
    const remainingUsage = this.#pendingUsage.takeAll();
    if (!this.#sessionCreated) {
      return;
    }

    const startMs = this.#clock.now();
    try {
      this.#repo.endSession({
        sessionId: this.#sessionId,
        endedAt: at,
        endReason: reason,
        ...(openTurns.length > 0 ? { openTurns } : {}),
        ...(remainingErrors.length > 0 ? { errors: remainingErrors } : {}),
        ...(remainingUsage.length > 0 ? { usage: remainingUsage } : {}),
      });
      const durationMs = this.#clock.now() - startMs;
      this.#log.debug(
        {
          sessionId: this.#sessionId,
          reason,
          abortedTurns: openTurns.length,
          durationMs: Number(durationMs.toFixed(3)),
        },
        "session_end_db_flush",
      );
    } catch (err) {
      this.#log.error(
        { err, sessionId: this.#sessionId, reason },
        "db_end_session_failed",
      );
    }
  }

  getLlmHistory(maxTokens?: number): readonly LlmMessage[] {
    return this.#memory.getLlmHistory(maxTokens);
  }

  hasInterruptedReply(): boolean {
    return this.#memory.hasInterruptedReply();
  }

  /**
   * Changes memory only. The counts go to SQLite in the turn flush of their turn, or at the
   * session end, so no database write happens on the audio and streaming hot path.
   */
  addUsage(delta: UsageDelta): void {
    this.#memory.addUsage(delta);
    this.#pendingUsage.add(delta);
  }

  private drainErrors(predicate: (err: StoredError) => boolean): StoredError[] {
    const matched: StoredError[] = [];
    for (let i = this.#pendingErrors.length - 1; i >= 0; i -= 1) {
      const item = this.#pendingErrors[i]!;
      if (predicate(item)) {
        matched.unshift(item);
        this.#pendingErrors.splice(i, 1);
      }
    }
    return matched;
  }
}
