import type { EndReason, TurnMetricsEvent } from "@amadeus/protocol";
import type { LlmMessage } from "../adapters/types.js";

export interface StoredTurn {
  readonly turnId: number;
  readonly role: "user" | "agent";
  readonly kind: "reply" | "clip";
  text: string;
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
  upsertUserTurn(turnId: number, text: string, createdAt: number): void;
  commitAgentTurn(params: {
    readonly turnId: number;
    readonly text: string;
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
  persistError(error: StoredError): void;
  persistSessionEnd(reason: EndReason, at: number): void;
  getLlmHistory(maxTokens?: number): readonly LlmMessage[];
}

const DEFAULT_HISTORY_TOKEN_CAP = 1500;
const CHARS_PER_TOKEN = 4;
const MESSAGE_TOKEN_OVERHEAD = 4;

function estimateMessageTokens(msg: LlmMessage): number {
  let len = msg.content ? msg.content.length : 0;
  if (msg.tool_calls) {
    for (const tc of msg.tool_calls) {
      len += tc.name.length + tc.argumentsJson.length;
    }
  }
  return Math.ceil(len / CHARS_PER_TOKEN) + MESSAGE_TOKEN_OVERHEAD;
}

interface HistoryPair {
  readonly turnId: number;
  readonly userText: string;
  readonly assistantText: string | null;
  readonly ackText: string | null;
  readonly replyText: string | null;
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
      ackText: null,
      replyText: null,
    });
  }

  commitAgentTurn(params: {
    readonly turnId: number;
    readonly text: string;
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
        ackText: params.ackText,
        replyText: params.replyText,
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
    this.metrics.push(metrics);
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
        const turnToolCalls = this.toolCalls.filter(
          (tc) => tc.turnId === pair.turnId,
        );
        const replyText = pair.replyText ?? "";
        const ackText = pair.ackText ?? "";

        let msgs: LlmMessage[];
        if (pair.assistantText!.trim() === "") {
          msgs = [userMsg];
        } else if (turnToolCalls.length > 0 && replyText.trim() !== "") {
          const toolCallAssistantMsg: LlmMessage = {
            role: "assistant",
            content: ackText.trim() !== "" ? ackText : null,
            tool_calls: turnToolCalls.map((tc) => ({
              id: tc.callId,
              name: tc.name,
              argumentsJson: tc.argsJson,
            })),
          };
          const toolResultMsgs: LlmMessage[] = turnToolCalls.map((tc) => ({
            role: "tool",
            tool_call_id: tc.callId,
            content: tc.resultJson,
          }));
          const replyAssistantMsg: LlmMessage = {
            role: "assistant",
            content: replyText,
          };
          msgs = [
            userMsg,
            toolCallAssistantMsg,
            ...toolResultMsgs,
            replyAssistantMsg,
          ];
        } else {
          msgs = [
            userMsg,
            { role: "assistant", content: pair.assistantText! },
          ];
        }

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
