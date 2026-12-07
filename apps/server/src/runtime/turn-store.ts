import type {
  ClientLatencySource,
  EndReason,
  TurnMetricsEvent,
} from "@amadeus/protocol";
import type { LlmMessage } from "../adapters/types.js";

export interface StoredTurn {
  readonly turnId: number;
  readonly role: "user" | "agent";
  readonly kind: "reply" | "clip";
  text: string;
  readonly spokenText: string | null;
  readonly ackText: string | null;
  readonly replyText: string | null;
  readonly playedMs: number | null;
  readonly interrupted: boolean;
  readonly heardEstimated: boolean;
  createdAt: number;
}

export interface StoredToolCall {
  readonly turnId: number;
  readonly callId: string;
  readonly name: string;
  readonly argsJson: string;
  readonly resultJson: string;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly createdAt: number;
}

export type StoredTurnMetrics = Omit<TurnMetricsEvent, "type">;

export interface StoredError {
  readonly turnId: number | null;
  readonly stage: string;
  readonly code: string;
  readonly message: string;
  readonly recoverable: boolean;
  readonly at: number;
}

export interface StoredSessionEnd {
  readonly reason: EndReason;
  readonly at: number;
}

export interface TurnStore {
  createSession?(params: {
    readonly timezone: string;
    readonly startedAt: number;
  }): void;
  upsertUserTurn(turnId: number, text: string, createdAt: number): void;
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
  }): void;
  storeClipTurn(params: {
    readonly turnId: number;
    readonly clip: "fallback" | "goodbye";
    readonly text: string;
    readonly createdAt: number;
  }): void;
  enqueueToolCall(params: {
    readonly turnId: number;
    readonly callId: string;
    readonly name: string;
    readonly argsJson: string;
    readonly resultJson: string;
    readonly ok: boolean;
    readonly durationMs: number;
    readonly createdAt: number;
  }): void;
  flushTurnMetrics(
    metrics: StoredTurnMetrics,
    options?: { readonly excludeFromHistory?: boolean },
  ): void;
  updateClientLatency(
    turnId: number,
    totalClientMs: number,
    clientLatencySource: ClientLatencySource,
  ): void;
  persistError(error: StoredError): void;
  persistSessionEnd(reason: EndReason, at: number): void;
  getLlmHistory(maxTokens?: number): readonly LlmMessage[];
}

const DEFAULT_HISTORY_TOKEN_CAP = 1500;
const CHARS_PER_TOKEN = 4;
const MESSAGE_TOKEN_OVERHEAD = 4;

function estimateMessageTokens(msg: LlmMessage): number {
  const len = msg.content ? msg.content.length : 0;
  return Math.ceil(len / CHARS_PER_TOKEN) + MESSAGE_TOKEN_OVERHEAD;
}

interface HistoryPair {
  readonly turnId: number;
  readonly userText: string;
  readonly assistantText: string | null;
}

/**
 * In-memory TurnStore implementation for Phase 1 Task 5a (5c adds SQLite).
 */
export class InMemoryTurnStore implements TurnStore {
  readonly turns: StoredTurn[] = [];
  readonly toolCalls: StoredToolCall[] = [];
  readonly metrics: StoredTurnMetrics[] = [];
  readonly errors: StoredError[] = [];
  sessionEnd: StoredSessionEnd | null = null;

  readonly #historyPairs: HistoryPair[] = [];
  readonly #excludedTurnIds = new Set<number>();
  readonly #pendingClientLatency = new Map<
    number,
    {
      readonly totalClientMs: number;
      readonly clientLatencySource: ClientLatencySource;
    }
  >();

  upsertUserTurn(turnId: number, text: string, createdAt: number): void {
    const existing = this.turns.find(
      (t) => t.turnId === turnId && t.role === "user",
    );
    if (existing) {
      existing.text = text;
      existing.createdAt = createdAt;
      const pair = this.#historyPairs.find((p) => p.turnId === turnId);
      if (pair) {
        this.#historyPairs[this.#historyPairs.indexOf(pair)] = {
          ...pair,
          userText: text,
        };
      }
      return;
    }

    this.turns.push({
      turnId,
      role: "user",
      kind: "reply",
      text,
      spokenText: null,
      ackText: null,
      replyText: null,
      playedMs: null,
      interrupted: false,
      heardEstimated: false,
      createdAt,
    });
    this.#historyPairs.push({
      turnId,
      userText: text,
      assistantText: null,
    });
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
  }): void {
    this.turns.push({
      turnId: params.turnId,
      role: "agent",
      kind: "reply",
      text: params.text,
      spokenText: params.spokenText ?? null,
      ackText: params.ackText,
      replyText: params.replyText,
      playedMs: params.playedMs,
      interrupted: params.interrupted,
      heardEstimated: params.heardEstimated,
      createdAt: params.createdAt,
    });

    const pairIdx = this.#historyPairs.findIndex(
      (p) => p.turnId === params.turnId,
    );
    if (pairIdx !== -1 && !this.#excludedTurnIds.has(params.turnId)) {
      const existing = this.#historyPairs[pairIdx]!;
      this.#historyPairs[pairIdx] = {
        ...existing,
        assistantText: params.text,
      };
    }
  }

  storeClipTurn(params: {
    readonly turnId: number;
    readonly clip: "fallback" | "goodbye";
    readonly text: string;
    readonly createdAt: number;
  }): void {
    this.turns.push({
      turnId: params.turnId,
      role: "agent",
      kind: "clip",
      text: params.text,
      spokenText: null,
      ackText: null,
      replyText: null,
      playedMs: null,
      interrupted: false,
      heardEstimated: false,
      createdAt: params.createdAt,
    });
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
    this.toolCalls.push({ ...params });
  }

  flushTurnMetrics(
    metrics: StoredTurnMetrics,
    options?: { readonly excludeFromHistory?: boolean },
  ): void {
    const pending = this.#pendingClientLatency.get(metrics.turn_id);
    if (pending) {
      this.#pendingClientLatency.delete(metrics.turn_id);
    }
    const merged: StoredTurnMetrics =
      pending && metrics.total_client_ms === null
        ? {
            ...metrics,
            total_client_ms: pending.totalClientMs,
            client_latency_source: pending.clientLatencySource,
          }
        : metrics;
    this.metrics.push(merged);
    if (options?.excludeFromHistory) {
      this.#excludedTurnIds.add(metrics.turn_id);
      const idx = this.#historyPairs.findIndex(
        (p) => p.turnId === metrics.turn_id,
      );
      if (idx !== -1) {
        this.#historyPairs.splice(idx, 1);
      }
    }
  }

  updateClientLatency(
    turnId: number,
    totalClientMs: number,
    clientLatencySource: ClientLatencySource,
  ): void {
    let updated = false;
    for (let i = 0; i < this.metrics.length; i += 1) {
      const m = this.metrics[i]!;
      if (m.turn_id === turnId) {
        this.metrics[i] = {
          ...m,
          total_client_ms: totalClientMs,
          client_latency_source: clientLatencySource,
        };
        updated = true;
      }
    }
    if (!updated) {
      this.#pendingClientLatency.set(turnId, {
        totalClientMs,
        clientLatencySource,
      });
    }
  }

  persistError(error: StoredError): void {
    this.errors.push(error);
  }

  persistSessionEnd(reason: EndReason, at: number): void {
    this.sessionEnd = { reason, at };
  }

  getLlmHistory(maxTokens = DEFAULT_HISTORY_TOKEN_CAP): readonly LlmMessage[] {
    // Include completed turn pairs (oldest dropped first) within token budget.
    const completed = this.#historyPairs.filter(
      (p) => p.assistantText !== null && !this.#excludedTurnIds.has(p.turnId),
    );

    const blocks: Array<{ readonly msgs: LlmMessage[]; readonly tokens: number }> =
      completed.map((pair) => {
        const userMsg: LlmMessage = { role: "user", content: pair.userText };
        const assistantMsg: LlmMessage = {
          role: "assistant",
          content: pair.assistantText!,
        };
        const msgs =
          pair.assistantText!.trim() !== ""
            ? [userMsg, assistantMsg]
            : [userMsg];
        const tokens = msgs.reduce(
          (sum, m) => sum + estimateMessageTokens(m),
          0,
        );
        return { msgs, tokens };
      });

    let total = blocks.reduce((sum, b) => sum + b.tokens, 0);
    let startIdx = 0;
    while (total > maxTokens && startIdx < blocks.length) {
      total -= blocks[startIdx]!.tokens;
      startIdx += 1;
    }

    const result: LlmMessage[] = [];
    for (let i = startIdx; i < blocks.length; i += 1) {
      result.push(...blocks[i]!.msgs);
    }
    return result;
  }
}
