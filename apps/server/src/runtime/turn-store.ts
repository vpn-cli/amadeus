import type {
  ClientLatencySource,
  EndReason,
  TurnMetricsEvent,
} from "@amadeus/protocol";
import type { LlmMessage } from "../adapters/types.js";
import { cutHeardWords, interruptedReplyNote } from "../pipeline/heard-history.js";
import { UsageAccumulator } from "../usage/accumulator.js";
import type { TurnUsageRow, UsageDelta } from "../usage/types.js";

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
  /**
   * The history of an LLM request. An interrupted reply that stops in a sentence gives a system
   * note with the heard words (G35), so no assistant message stops in the middle of a sentence.
   */
  getLlmHistory(maxTokens?: number): readonly LlmMessage[];
  /**
   * The same history with the full heard text of each interrupted reply (`heardCaptionText`,
   * with the cut words and `...`). It is for server rules that read what the caller heard, for
   * example the spoken-confirmation guard. It never goes to the LLM.
   */
  getHeardHistory(maxTokens?: number): readonly LlmMessage[];
  /**
   * Adds usage counts of one turn, stage, adapter and model. Changes memory only: no database
   * write, so it is safe on the audio and streaming hot path.
   */
  addUsage(delta: UsageDelta): void;
}

/** The history cap of an LLM request, in estimated tokens, when a call gives no cap (voice-v3.3). */
export const DEFAULT_HISTORY_TOKEN_CAP = 1500;
const CHARS_PER_TOKEN = 4;
const MESSAGE_TOKEN_OVERHEAD = 4;

/**
 * Estimated prompt tokens of one history message. A `tool_calls` message also counts the
 * length of each tool name and arguments JSON (same formula as reverted commit 464305e).
 */
export function estimateMessageTokens(msg: LlmMessage): number {
  let len = msg.content ? msg.content.length : 0;
  if (msg.tool_calls) {
    for (const tc of msg.tool_calls) {
      len += tc.name.length + tc.argumentsJson.length;
    }
  }
  return Math.ceil(len / CHARS_PER_TOKEN) + MESSAGE_TOKEN_OVERHEAD;
}

/**
 * G25: the tool exchange of one turn: one assistant message with `tool_calls` and one `tool`
 * message for each call. Only stored calls are used, and each stored call has a result (ok, tool
 * error, or tool_timeout). The real call IDs from the LLM are kept. A repeated call ID keeps its
 * first stored row. Returns `[]` when the turn has no stored tool call.
 */
function buildToolExchange(
  turnToolCalls: readonly StoredToolCall[],
): LlmMessage[] {
  const seen = new Set<string>();
  const calls: StoredToolCall[] = [];
  for (const tc of turnToolCalls) {
    if (!seen.has(tc.callId)) {
      seen.add(tc.callId);
      calls.push(tc);
    }
  }
  if (calls.length === 0) {
    return [];
  }
  return [
    {
      role: "assistant",
      content: null,
      tool_calls: calls.map((tc) => ({
        id: tc.callId,
        name: tc.name,
        argumentsJson: tc.argsJson,
      })),
    },
    ...calls.map(
      (tc): LlmMessage => ({
        role: "tool",
        tool_call_id: tc.callId,
        content: tc.resultJson,
      }),
    ),
  ];
}

interface HistoryPair {
  readonly turnId: number;
  readonly userText: string;
  /** `heardCaptionText` of the turn. null: the turn has no committed agent text. */
  readonly assistantText: string | null;
  /** true: the caller interrupted the reply, so `assistantText` can stop in a sentence. */
  readonly interrupted: boolean;
}

/** Which form of an interrupted reply a history gives: the G35 note for the LLM, or the heard text. */
type HistoryForm = "llm" | "heard";

/**
 * In-memory TurnStore implementation for Phase 1 Task 5a (5c adds SQLite).
 */
export class InMemoryTurnStore implements TurnStore {
  readonly turns: StoredTurn[] = [];
  readonly toolCalls: StoredToolCall[] = [];
  readonly metrics: StoredTurnMetrics[] = [];
  readonly errors: StoredError[] = [];
  sessionEnd: StoredSessionEnd | null = null;

  readonly #usage = new UsageAccumulator();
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
      interrupted: false,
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
        interrupted: params.interrupted,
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

  addUsage(delta: UsageDelta): void {
    this.#usage.add(delta);
  }

  /** The usage totals of the call, sorted with compareUsageKeys. Rows are never removed. */
  get usage(): readonly TurnUsageRow[] {
    return this.#usage.rows();
  }

  /**
   * LLM history (DESIGN §7.2, G25, G35): for each completed turn, the user message, then the tool
   * exchange (when the turn has stored tool calls), then the assistant message with
   * `heardCaptionText` (when it is not empty). For an interrupted reply that stops in a sentence,
   * a system note with the heard words takes the place of the assistant message (G35). The token
   * cap drops whole turns, oldest first, so a `tool` message never stays without its `tool_calls`
   * message.
   */
  getLlmHistory(maxTokens = DEFAULT_HISTORY_TOKEN_CAP): readonly LlmMessage[] {
    return this.#history(maxTokens, "llm");
  }

  /** The history with the full `heardCaptionText` of each interrupted reply. Not for the LLM. */
  getHeardHistory(maxTokens = DEFAULT_HISTORY_TOKEN_CAP): readonly LlmMessage[] {
    return this.#history(maxTokens, "heard");
  }

  #history(maxTokens: number, form: HistoryForm): readonly LlmMessage[] {
    const completed = this.#historyPairs.filter(
      (p) => p.assistantText !== null && !this.#excludedTurnIds.has(p.turnId),
    );

    const blocks: Array<{ readonly msgs: LlmMessage[]; readonly tokens: number }> =
      completed.map((pair) => {
        const msgs: LlmMessage[] = [
          { role: "user", content: pair.userText },
          ...buildToolExchange(
            this.toolCalls.filter((tc) => tc.turnId === pair.turnId),
          ),
        ];
        const heardText = pair.assistantText!;
        const cutWords =
          form === "llm" && pair.interrupted ? cutHeardWords(heardText) : null;
        if (cutWords !== null) {
          // G35: no assistant message stops in a sentence. No heard word gives no message.
          if (cutWords !== "") {
            msgs.push({ role: "system", content: interruptedReplyNote(cutWords) });
          }
        } else if (heardText.trim() !== "") {
          msgs.push({ role: "assistant", content: heardText });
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
