import type {
  ClientLatencySource,
  EndReason,
  GetSessionResponse,
  TranscriptItem,
  TranscriptToolCall,
  TurnOutcome,
} from "@amadeus/protocol";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import type {
  StoredError,
  StoredTurnMetrics,
} from "../runtime/turn-store.js";
import { compareUsageKeys, type TurnUsageRow } from "../usage/types.js";
import type { AppDb } from "./client.js";
import {
  errors,
  sessions,
  toolCalls,
  turnMetrics,
  turns,
  turnUsage,
} from "./schema.js";

export interface RepoUserTurnInput {
  readonly turnId: number;
  readonly text: string;
  readonly createdAt: number;
}

export interface RepoAgentTurnInput {
  readonly turnId: number;
  readonly text: string;
  readonly spokenText: string | null;
  readonly playedMs: number;
  readonly interrupted: boolean;
  readonly heardEstimated: boolean;
  readonly createdAt: number;
}

export interface RepoClipTurnInput {
  readonly turnId: number;
  readonly text: string;
  readonly createdAt: number;
}

export interface RepoToolCallInput {
  readonly turnId: number;
  readonly name: string;
  readonly argsJson: string;
  readonly resultJson: string | null;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly createdAt: number;
}

export interface FlushTurnInput {
  readonly sessionId: string;
  readonly userTurn?: RepoUserTurnInput;
  readonly agentTurn?: RepoAgentTurnInput;
  readonly clipTurn?: RepoClipTurnInput;
  readonly toolCalls?: readonly RepoToolCallInput[];
  readonly metrics?: StoredTurnMetrics;
  readonly errors?: readonly StoredError[];
  /** Usage rows. Each row adds its counters to the stored row with the same key. */
  readonly usage?: readonly TurnUsageRow[];
}

export interface CreateSessionInput {
  readonly id: string;
  readonly startedAt: number;
  readonly timezone: string;
  readonly config: Record<string, unknown>;
}

export interface EndSessionInput {
  readonly sessionId: string;
  readonly endedAt: number;
  readonly endReason: EndReason;
  readonly openTurns?: readonly FlushTurnInput[];
  readonly errors?: readonly StoredError[];
  /** Usage rows. Each row adds its counters to the stored row with the same key. */
  readonly usage?: readonly TurnUsageRow[];
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function safeParseConfig(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

type DbExecutor = Pick<AppDb, "insert" | "update">;

/**
 * Adds the counters of each usage row to the stored row with the same
 * (session, turn, stage, adapter, model) key. Inserts the row if no stored row exists.
 * A new row gets the source "pipeline" for each stage with no mark. A stored source
 * becomes "adapter" when the row has the mark, and never goes back to "pipeline".
 */
function writeUsageRows(
  tx: DbExecutor,
  sessionId: string,
  rows: readonly TurnUsageRow[] | undefined,
): void {
  if (!rows) {
    return;
  }
  for (const row of rows) {
    tx.insert(turnUsage)
      .values({
        sessionId,
        turnId: row.turnId,
        stage: row.stage,
        adapter: row.adapter,
        model: row.model,
        sttAudioMs: row.sttAudioMs,
        llmPromptTokens: row.llmPromptTokens,
        llmCompletionTokens: row.llmCompletionTokens,
        llmRequests: row.llmRequests,
        llmRequestsWithoutUsage: row.llmRequestsWithoutUsage,
        ttsChars: row.ttsChars,
        sttSource: row.sttSource ?? "pipeline",
        ttsSource: row.ttsSource ?? "pipeline",
      })
      .onConflictDoUpdate({
        target: [
          turnUsage.sessionId,
          turnUsage.turnId,
          turnUsage.stage,
          turnUsage.adapter,
          turnUsage.model,
        ],
        set: {
          sttAudioMs: sql`${turnUsage.sttAudioMs} + ${row.sttAudioMs}`,
          llmPromptTokens: sql`${turnUsage.llmPromptTokens} + ${row.llmPromptTokens}`,
          llmCompletionTokens: sql`${turnUsage.llmCompletionTokens} + ${row.llmCompletionTokens}`,
          llmRequests: sql`${turnUsage.llmRequests} + ${row.llmRequests}`,
          llmRequestsWithoutUsage: sql`${turnUsage.llmRequestsWithoutUsage} + ${row.llmRequestsWithoutUsage}`,
          ttsChars: sql`${turnUsage.ttsChars} + ${row.ttsChars}`,
          // A source becomes "adapter" only with a mark. It never goes back to "pipeline".
          ...(row.sttSource === "adapter" ? { sttSource: "adapter" as const } : {}),
          ...(row.ttsSource === "adapter" ? { ttsSource: "adapter" as const } : {}),
        },
      })
      .run();
  }
}

function writeTurnBatch(tx: DbExecutor, batch: FlushTurnInput): void {
  if (batch.userTurn) {
    tx.insert(turns)
      .values({
        sessionId: batch.sessionId,
        turnId: batch.userTurn.turnId,
        role: "user",
        kind: "reply",
        text: batch.userTurn.text,
        spokenText: null,
        playedMs: null,
        interrupted: false,
        heardEstimated: false,
        createdAt: batch.userTurn.createdAt,
      })
      .onConflictDoUpdate({
        target: [turns.sessionId, turns.turnId, turns.role],
        set: {
          text: batch.userTurn.text,
          createdAt: batch.userTurn.createdAt,
        },
      })
      .run();
  }

  if (batch.agentTurn) {
    tx.insert(turns)
      .values({
        sessionId: batch.sessionId,
        turnId: batch.agentTurn.turnId,
        role: "agent",
        kind: "reply",
        text: batch.agentTurn.text,
        spokenText: batch.agentTurn.spokenText,
        playedMs: batch.agentTurn.playedMs,
        interrupted: batch.agentTurn.interrupted,
        heardEstimated: batch.agentTurn.heardEstimated,
        createdAt: batch.agentTurn.createdAt,
      })
      .onConflictDoUpdate({
        target: [turns.sessionId, turns.turnId, turns.role],
        set: {
          text: batch.agentTurn.text,
          spokenText: batch.agentTurn.spokenText,
          playedMs: batch.agentTurn.playedMs,
          interrupted: batch.agentTurn.interrupted,
          heardEstimated: batch.agentTurn.heardEstimated,
          createdAt: batch.agentTurn.createdAt,
        },
      })
      .run();
  }

  if (batch.clipTurn) {
    tx.insert(turns)
      .values({
        sessionId: batch.sessionId,
        turnId: batch.clipTurn.turnId,
        role: "agent",
        kind: "clip",
        text: batch.clipTurn.text,
        spokenText: null,
        playedMs: null,
        interrupted: false,
        heardEstimated: false,
        createdAt: batch.clipTurn.createdAt,
      })
      .onConflictDoUpdate({
        target: [turns.sessionId, turns.turnId, turns.role],
        set: {
          text: batch.clipTurn.text,
          createdAt: batch.clipTurn.createdAt,
        },
      })
      .run();
  }

  if (batch.toolCalls && batch.toolCalls.length > 0) {
    tx.insert(toolCalls)
      .values(
        batch.toolCalls.map((tc) => ({
          sessionId: batch.sessionId,
          turnId: tc.turnId,
          name: tc.name,
          argsJson: tc.argsJson,
          resultJson: tc.resultJson,
          ok: tc.ok,
          durationMs: tc.durationMs,
          createdAt: tc.createdAt,
        })),
      )
      .run();
  }

  if (batch.metrics) {
    const m = batch.metrics;
    tx.insert(turnMetrics)
      .values({
        sessionId: batch.sessionId,
        turnId: m.turn_id,
        t0Seq: m.t0_seq,
        vadEndMs: m.vad_end_ms,
        sttFinalMs: m.stt_final_ms,
        llmFirstTokenMs: m.llm_first_token_ms,
        firstSentenceMs: m.first_sentence_ms,
        toolMs: m.tool_ms,
        firstSentenceStartMs: m.first_sentence_start_ms,
        toolStartMs: m.tool_start_ms,
        ackAudioMs: m.ack_audio_ms,
        ttsFirstAudioMs: m.tts_first_audio_ms,
        totalMs: m.total_ms,
        totalClientMs: m.total_client_ms,
        clientLatencySource: m.client_latency_source,
        detectToStopMs: m.detect_to_stop_ms,
        llmProvider: m.llm_provider,
        outcome: m.outcome,
      })
      .onConflictDoUpdate({
        target: [turnMetrics.sessionId, turnMetrics.turnId],
        set: {
          t0Seq: m.t0_seq,
          vadEndMs: m.vad_end_ms,
          sttFinalMs: m.stt_final_ms,
          llmFirstTokenMs: m.llm_first_token_ms,
          firstSentenceMs: m.first_sentence_ms,
          toolMs: m.tool_ms,
          firstSentenceStartMs: m.first_sentence_start_ms,
          toolStartMs: m.tool_start_ms,
          ackAudioMs: m.ack_audio_ms,
          ttsFirstAudioMs: m.tts_first_audio_ms,
          totalMs: m.total_ms,
          totalClientMs: m.total_client_ms,
          clientLatencySource: m.client_latency_source,
          detectToStopMs: m.detect_to_stop_ms,
          llmProvider: m.llm_provider,
          outcome: m.outcome,
        },
      })
      .run();
  }

  if (batch.errors && batch.errors.length > 0) {
    tx.insert(errors)
      .values(
        batch.errors.map((err) => ({
          sessionId: batch.sessionId,
          turnId: err.turnId,
          stage: err.stage,
          code: err.code,
          message: err.message,
          recoverable: err.recoverable,
          at: err.at,
        })),
      )
      .run();
  }

  writeUsageRows(tx, batch.sessionId, batch.usage);
}

/**
 * Synchronous Drizzle repository for session, turn, tool-call, metrics, and error persistence.
 */
export class TurnRepository {
  readonly #db: AppDb;

  constructor(db: AppDb) {
    this.#db = db;
  }

  createSession(input: CreateSessionInput): void {
    this.#db
      .insert(sessions)
      .values({
        id: input.id,
        startedAt: input.startedAt,
        endedAt: null,
        endReason: null,
        timezone: input.timezone,
        configJson: JSON.stringify(input.config),
      })
      .run();
  }

  flushTurn(input: FlushTurnInput): void {
    this.#db.transaction((tx) => {
      writeTurnBatch(tx, input);
    });
  }

  updateTurnClientLatency(
    sessionId: string,
    turnId: number,
    totalClientMs: number,
    clientLatencySource: ClientLatencySource,
  ): void {
    this.#db
      .update(turnMetrics)
      .set({
        totalClientMs,
        clientLatencySource,
      })
      .where(
        and(
          eq(turnMetrics.sessionId, sessionId),
          eq(turnMetrics.turnId, turnId),
        ),
      )
      .run();
  }

  flushClipTurn(
    sessionId: string,
    clipTurn: RepoClipTurnInput,
    pendingErrors: readonly StoredError[] = [],
  ): void {
    this.#db.transaction((tx) => {
      writeTurnBatch(tx, {
        sessionId,
        clipTurn,
        errors: pendingErrors,
      });
    });
  }

  flushErrors(sessionId: string, pendingErrors: readonly StoredError[]): void {
    if (pendingErrors.length === 0) {
      return;
    }
    this.#db
      .insert(errors)
      .values(
        pendingErrors.map((err) => ({
          sessionId,
          turnId: err.turnId,
          stage: err.stage,
          code: err.code,
          message: err.message,
          recoverable: err.recoverable,
          at: err.at,
        })),
      )
      .run();
  }

  endSession(input: EndSessionInput): void {
    this.#db.transaction((tx) => {
      if (input.openTurns) {
        for (const openTurn of input.openTurns) {
          writeTurnBatch(tx, openTurn);
        }
      }
      if (input.errors && input.errors.length > 0) {
        tx.insert(errors)
          .values(
            input.errors.map((err) => ({
              sessionId: input.sessionId,
              turnId: err.turnId,
              stage: err.stage,
              code: err.code,
              message: err.message,
              recoverable: err.recoverable,
              at: err.at,
            })),
          )
          .run();
      }
      writeUsageRows(tx, input.sessionId, input.usage);
      tx.update(sessions)
        .set({
          endedAt: input.endedAt,
          endReason: input.endReason,
        })
        .where(eq(sessions.id, input.sessionId))
        .run();
    });
  }

  /**
   * Gives the id of the session with the largest started_at.
   * Gives null if the database has no session.
   */
  getLatestSessionId(): string | null {
    const row = this.#db
      .select({ id: sessions.id })
      .from(sessions)
      .orderBy(desc(sessions.startedAt), desc(sessions.id))
      .limit(1)
      .get();
    return row?.id ?? null;
  }

  /**
   * Gives the usage rows of a session, sorted with compareUsageKeys.
   * Gives [] for a session with no usage and for an unknown session.
   * A row has sttSource or ttsSource ("adapter") only if its column is "adapter".
   */
  getTurnUsage(sessionId: string): TurnUsageRow[] {
    const rows = this.#db
      .select()
      .from(turnUsage)
      .where(eq(turnUsage.sessionId, sessionId))
      .all();
    return rows
      .map(
        (r): TurnUsageRow => ({
          turnId: r.turnId,
          stage: r.stage,
          adapter: r.adapter,
          model: r.model,
          sttAudioMs: r.sttAudioMs,
          llmPromptTokens: r.llmPromptTokens,
          llmCompletionTokens: r.llmCompletionTokens,
          llmRequests: r.llmRequests,
          llmRequestsWithoutUsage: r.llmRequestsWithoutUsage,
          ttsChars: r.ttsChars,
          ...(r.sttSource === "adapter" ? { sttSource: "adapter" as const } : {}),
          ...(r.ttsSource === "adapter" ? { ttsSource: "adapter" as const } : {}),
        }),
      )
      .sort(compareUsageKeys);
  }

  getSession(sessionId: string): GetSessionResponse | null {
    const sessionRow = this.#db
      .select()
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get();
    if (!sessionRow) {
      return null;
    }

    const turnRows = this.#db
      .select()
      .from(turns)
      .where(eq(turns.sessionId, sessionId))
      .orderBy(asc(turns.id))
      .all();

    const toolCallRows = this.#db
      .select()
      .from(toolCalls)
      .where(eq(toolCalls.sessionId, sessionId))
      .orderBy(asc(toolCalls.id))
      .all();

    const metricRows = this.#db
      .select()
      .from(turnMetrics)
      .where(eq(turnMetrics.sessionId, sessionId))
      .orderBy(asc(turnMetrics.id))
      .all();

    const errorRows = this.#db
      .select()
      .from(errors)
      .where(eq(errors.sessionId, sessionId))
      .orderBy(asc(errors.id))
      .all();

    const toolsByTurn = new Map<number, TranscriptToolCall[]>();
    for (const tc of toolCallRows) {
      const list = toolsByTurn.get(tc.turnId) ?? [];
      list.push({
        name: tc.name,
        args: safeJsonParse(tc.argsJson),
        result: tc.resultJson === null ? null : safeJsonParse(tc.resultJson),
        ok: tc.ok,
        duration_ms: tc.durationMs,
      });
      toolsByTurn.set(tc.turnId, list);
    }

    const agentTurnIds = new Set<number>();
    for (const row of turnRows) {
      if (row.role === "agent") {
        agentTurnIds.add(row.turnId);
      }
    }

    const transcript: TranscriptItem[] = turnRows.map((row) => {
      const attachTools =
        row.role === "agent" || !agentTurnIds.has(row.turnId);
      return {
        turn_id: row.turnId,
        role: row.role,
        kind: row.kind,
        text: row.text,
        spoken_text: row.spokenText,
        played_ms: row.playedMs,
        interrupted: row.interrupted,
        heard_estimated: row.heardEstimated,
        tool_calls: attachTools ? (toolsByTurn.get(row.turnId) ?? []) : [],
        created_at: row.createdAt,
      };
    });

    return {
      session: {
        id: sessionRow.id,
        started_at: sessionRow.startedAt,
        ended_at: sessionRow.endedAt,
        end_reason: sessionRow.endReason,
        timezone: sessionRow.timezone,
        config: safeParseConfig(sessionRow.configJson),
      },
      transcript,
      metrics: metricRows.map((m) => ({
        turn_id: m.turnId,
        t0_seq: m.t0Seq,
        vad_end_ms: m.vadEndMs,
        stt_final_ms: m.sttFinalMs,
        llm_first_token_ms: m.llmFirstTokenMs,
        first_sentence_ms: m.firstSentenceMs,
        tool_ms: m.toolMs,
        first_sentence_start_ms: m.firstSentenceStartMs,
        tool_start_ms: m.toolStartMs,
        ack_audio_ms: m.ackAudioMs,
        tts_first_audio_ms: m.ttsFirstAudioMs,
        total_ms: m.totalMs,
        total_client_ms: m.totalClientMs,
        client_latency_source: m.clientLatencySource as
          | "outputLatency"
          | "baseLatency"
          | "none"
          | null,
        detect_to_stop_ms: m.detectToStopMs,
        llm_provider: m.llmProvider,
        outcome: m.outcome as TurnOutcome,
      })),
      errors: errorRows.map((e) => ({
        turn_id: e.turnId,
        stage: e.stage,
        code: e.code,
        message: e.message,
        recoverable: e.recoverable,
        at: e.at,
      })),
    };
  }
}
