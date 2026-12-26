import type {
  LlmMessage,
  LlmStreamEvent,
  ToolDefinition,
} from "../../adapters/types.js";
import { detectClosingTurn } from "../../pipeline/closing-turn.js";
import { G16bLookahead } from "../../pipeline/lookahead.js";
import {
  detectOrderIntent,
  extractOrderIdsFromUserText,
} from "../../pipeline/order-intent.js";
import {
  buildContextLines,
  buildSystemPromptWithTime,
} from "../../pipeline/prompt.js";
import { DEFAULT_HISTORY_TOKEN_CAP } from "../turn-store.js";
import {
  emitStageError,
  getOrCreateAbortController,
  makeRequestKey,
  type RuntimeExecutorContext,
  type TurnReplyStream,
  type TurnToolContext,
} from "./context.js";
import { flushReplyBufferedSentences, runFlushChunker } from "./tts.js";

type LlmRequestPurpose = "initial" | "follow_up" | "retry" | "failover";

interface LlmStreamRequestMeta {
  readonly turnId: number;
  readonly reqGen: number;
  readonly purpose: LlmRequestPurpose;
  readonly toolChoice: "auto" | "required";
}

type StreamWithMeta = (
  messages: readonly LlmMessage[],
  tools: readonly ToolDefinition[],
  signal: AbortSignal,
  meta?: LlmStreamRequestMeta,
) => AsyncIterable<LlmStreamEvent>;

function resolveLlmPurpose(
  ctx: RuntimeExecutorContext,
  turnId: number,
  modelIndex: number,
  isFollowUp: boolean,
): LlmRequestPurpose {
  const prev = ctx.lastLlmPhaseAttempt.get(turnId);
  const state = ctx.getState();

  let purpose: LlmRequestPurpose;
  if (!prev || prev.isFollowUp !== isFollowUp || modelIndex < prev.modelIndex) {
    purpose = isFollowUp ? "follow_up" : "initial";
  } else if (modelIndex > prev.modelIndex) {
    purpose = "failover";
  } else if (state.toolUseRetried) {
    purpose = "retry";
  } else {
    purpose = isFollowUp ? "follow_up" : "initial";
  }

  ctx.lastLlmPhaseAttempt.set(turnId, { isFollowUp, modelIndex });
  return purpose;
}

function markConsumerEmit(iterable: unknown): void {
  const maybe = iterable as { markConsumerEmit?: () => void };
  if (typeof maybe.markConsumerEmit === "function") {
    maybe.markConsumerEmit();
  }
}

function getOrCreateReplyStream(
  ctx: RuntimeExecutorContext,
  key: string,
): TurnReplyStream {
  let stream = ctx.replyStreams.get(key);
  if (!stream) {
    stream = {
      bufferedSentences: [],
      ttsTurn: null,
      nextSentenceIdx: 0,
      startedTts: false,
      endedTts: false,
    };
    ctx.replyStreams.set(key, stream);
  }
  return stream;
}

/**
 * Builds the prompt message list for a turn, including prior history and tool follow-ups.
 * - `system_end` (default): [system prompt + context lines, ...history, user, ...tool messages].
 * - `before_user` (G31): [system prompt, ...history, context lines as a system message, user,
 *   ...tool messages]. The start of the request stays the same during a call, for a prompt cache.
 * The history has at most `ctx.historyTokenCap` estimated tokens (default DEFAULT_HISTORY_TOKEN_CAP).
 */
export function buildLlmMessages(
  ctx: RuntimeExecutorContext,
  turnId: number,
): readonly LlmMessage[] {
  const state = ctx.getState();
  const timezone = state.timezone || "UTC";
  const wallNow = ctx.clock.wallNow();
  const knownOrderIds = ctx.getKnownOrderIds();
  const history = ctx.turnStore.getLlmHistory(
    ctx.historyTokenCap ?? DEFAULT_HISTORY_TOKEN_CAP,
  );
  const userMessage: LlmMessage = { role: "user", content: state.turnUserText };
  const messages: LlmMessage[] =
    ctx.contextPlacement === "before_user"
      ? [
          { role: "system", content: ctx.systemPrompt },
          ...history,
          {
            role: "system",
            content: buildContextLines(timezone, wallNow, knownOrderIds),
          },
          userMessage,
        ]
      : [
          {
            role: "system",
            content: buildSystemPromptWithTime(
              ctx.systemPrompt,
              timezone,
              wallNow,
              knownOrderIds,
            ),
          },
          ...history,
          userMessage,
        ];
  const toolCtx = ctx.toolContexts.get(turnId);
  if (toolCtx) {
    messages.push(...toolCtx.messages);
  }
  return messages;
}

/**
 * Resolves G21 `tool_choice` for a turn request: `"required"` only on the first
 * request of an order-intent turn when `turnUserText` contains an order ID or
 * `knownOrderIds` has exactly one entry; `"auto"` otherwise.
 * G28: a closing turn (see `detectClosingTurn`) always gives `"auto"`.
 */
export function resolveTurnToolChoice(params: {
  readonly isFollowUp: boolean;
  readonly hasTools: boolean;
  readonly turnUserText: string;
  readonly knownOrderIds: readonly string[];
}): "auto" | "required" {
  if (params.isFollowUp || !params.hasTools) {
    return "auto";
  }
  // G28 (amends G21): a closing turn does not force a tool call.
  if (detectClosingTurn(params.turnUserText)) {
    return "auto";
  }
  if (!detectOrderIntent(params.turnUserText)) {
    return "auto";
  }
  const hasOrderIdInText =
    extractOrderIdsFromUserText(params.turnUserText).length > 0;
  if (hasOrderIdInText || params.knownOrderIds.length === 1) {
    return "required";
  }
  return "auto";
}

function abortPriorTurnRequests(
  ctx: RuntimeExecutorContext,
  turnId: number,
  currentReqGen: number,
): void {
  const prefix = `${turnId}:`;
  const currentKey = makeRequestKey(turnId, currentReqGen);
  for (const [key, ac] of ctx.abortControllers) {
    if (!key.startsWith(prefix) || key === currentKey) {
      continue;
    }
    const suffix = key.slice(prefix.length);
    if (/^\d+$/.test(suffix)) {
      ac.abort();
      ctx.abortControllers.delete(key);
    }
  }
}

/**
 * Starts streaming an LLM completion for `(turnId, reqGen)` using the exact `modelIndex`.
 */
export function runStartLlm(
  ctx: RuntimeExecutorContext,
  turnId: number,
  reqGen: number,
  modelIndex: number,
): void {
  abortPriorTurnRequests(ctx, turnId, reqGen);
  const adapter = ctx.llmAdapters[modelIndex];
  if (!adapter) {
    emitStageError(
      ctx,
      "llm",
      new Error(`No LLM adapter configured at index ${modelIndex}`),
      {
        turnId,
        reqGen,
        preFirstToken: true,
      },
    );
    return;
  }

  const key = makeRequestKey(turnId, reqGen);
  ctx.llmEmptyDiagnostics.delete(turnId);
  const ac = getOrCreateAbortController(ctx, turnId, reqGen);
  const state = ctx.getState();
  const toolCtx = ctx.toolContexts.get(turnId);
  const isFollowUp = toolCtx?.hasFollowUp === true;
  const purpose = resolveLlmPurpose(ctx, turnId, modelIndex, isFollowUp);
  const toolChoice = resolveTurnToolChoice({
    isFollowUp,
    hasTools: ctx.toolExecutor.definitions.length > 0,
    turnUserText: state.turnUserText,
    knownOrderIds: ctx.getKnownOrderIds(),
  });
  const messages = buildLlmMessages(ctx, turnId);
  const providerLabel = `${adapter.name}:${adapter.model}`;

  const lookahead = new G16bLookahead();
  let releasedFirstToken = false;
  let speakableChars = 0;
  let visibleContentChars = 0;
  let lastFinishReason: string | null = null;

  void (async () => {
    let reportedUsage = false;
    try {
      let preToolText = "";
      let handledToolLookahead = false;
      let lateToolAfterReply = false;
      const toolCalls: Array<{
        readonly id: string;
        readonly name: string;
        readonly argumentsJson: string;
      }> = [];

      const iterable = (adapter.stream as StreamWithMeta).call(
        adapter,
        messages,
        ctx.toolExecutor.definitions,
        ac.signal,
        { turnId, reqGen, purpose, toolChoice },
      );

      for await (const ev of iterable) {
        if (ev.type === "done" && ev.usage) {
          reportedUsage = true;
          ctx.turnStore.addUsage({
            turnId,
            stage: "llm",
            adapter: adapter.name,
            model: adapter.model,
            llmPromptTokens: ev.usage.promptTokens,
            llmCompletionTokens: ev.usage.completionTokens,
          });
        }
        if (ctx.isClosed() || ac.signal.aborted) {
          return;
        }
        if (ev.type === "token") {
          visibleContentChars += ev.text.length;
          const released = lookahead.pushToken(ev.text);
          if (released.length > 0) {
            const stream = getOrCreateReplyStream(ctx, key);
            for (const s of released) {
              speakableChars += s.length;
              stream.bufferedSentences.push(s);
            }
            if (!releasedFirstToken) {
              releasedFirstToken = true;
              const tokenAt = ctx.clock.now();
              markConsumerEmit(iterable);
              ctx.turnTimer.recordLlmFirstToken(
                turnId,
                tokenAt,
                isFollowUp,
                providerLabel,
              );
              ctx.enqueue({
                type: "LLM_FIRST_TOKEN",
                at: tokenAt,
                turnId,
                reqGen,
              });
            }
            flushReplyBufferedSentences(ctx, turnId, reqGen, stream);
          }
        } else if (ev.type === "tool_call") {
          if (!handledToolLookahead) {
            handledToolLookahead = true;
            markConsumerEmit(iterable);
            const outcome = lookahead.onToolCall();
            preToolText = outcome.preToolText;
            lateToolAfterReply = outcome.alreadyReleased;
          }
          toolCalls.push({
            id: ev.id,
            name: ev.name,
            argumentsJson: ev.argumentsJson,
          });
        } else if (ev.type === "done") {
          lastFinishReason = ev.finishReason;
          if (ev.finishReason === "abort") {
            return;
          }
          if (
            !ctx.isClosed() &&
            !ac.signal.aborted &&
            toolCalls.length === 0
          ) {
            const finalSentences = lookahead.finish();
            if (finalSentences.length > 0) {
              const stream = getOrCreateReplyStream(ctx, key);
              for (const s of finalSentences) {
                speakableChars += s.length;
                stream.bufferedSentences.push(s);
              }
              if (!releasedFirstToken) {
                releasedFirstToken = true;
                const doneTokenAt = ctx.clock.now();
                markConsumerEmit(iterable);
                ctx.turnTimer.recordLlmFirstToken(
                  turnId,
                  doneTokenAt,
                  isFollowUp,
                  providerLabel,
                );
                ctx.enqueue({
                  type: "LLM_FIRST_TOKEN",
                  at: doneTokenAt,
                  turnId,
                  reqGen,
                });
              }
              flushReplyBufferedSentences(ctx, turnId, reqGen, stream);
            }
          }
        }
      }

      if (ctx.isClosed() || ac.signal.aborted) {
        return;
      }

      const now = ctx.clock.now();
      if (toolCalls.length > 0) {
        const nextToolCtx: TurnToolContext = toolCtx ?? {
          messages: [],
          pendingCalls: new Map(),
          resultsByCallId: new Map(),
          preToolText,
          lastAssistantCalls: [],
          hasFollowUp: false,
        };
        nextToolCtx.preToolText = preToolText;
        nextToolCtx.lastAssistantCalls = toolCalls;
        for (const tc of toolCalls) {
          nextToolCtx.pendingCalls.set(tc.id, {
            callId: tc.id,
            name: tc.name,
            argumentsJson: tc.argumentsJson,
          });
        }
        nextToolCtx.messages.push({
          role: "assistant",
          content: preToolText.length > 0 ? preToolText : null,
          tool_calls: toolCalls,
        });
        ctx.toolContexts.set(turnId, nextToolCtx);

        ctx.turnTimer.recordLlmToolCall(turnId, now, isFollowUp, providerLabel);
        ctx.enqueue({
          type: "LLM_TOOL_CALL",
          at: now,
          turnId,
          reqGen,
          calls: toolCalls.map((c) => ({ callId: c.id, name: c.name })),
          preToolText,
        });
        if (lateToolAfterReply) {
          runFlushChunker(ctx, turnId, reqGen);
        }
        return;
      }

      const finalSentences = lookahead.finish();
      if (finalSentences.length > 0) {
        const stream = getOrCreateReplyStream(ctx, key);
        for (const s of finalSentences) {
          speakableChars += s.length;
          stream.bufferedSentences.push(s);
        }
        if (!releasedFirstToken) {
          releasedFirstToken = true;
          ctx.turnTimer.recordLlmFirstToken(
            turnId,
            now,
            isFollowUp,
            providerLabel,
          );
          ctx.enqueue({ type: "LLM_FIRST_TOKEN", at: now, turnId, reqGen });
        }
        flushReplyBufferedSentences(ctx, turnId, reqGen, stream);
      }

      if (speakableChars === 0) {
        const maybeDiag = iterable as {
          getDiagnostics?: () => {
            readonly contentChars: number;
            readonly reasoningChars: number;
            readonly toolCallCount: number;
            readonly finishReason: string | null;
          };
        };
        const diag =
          typeof maybeDiag.getDiagnostics === "function"
            ? maybeDiag.getDiagnostics()
            : undefined;
        ctx.llmEmptyDiagnostics.set(turnId, {
          contentChars: diag?.contentChars ?? visibleContentChars,
          reasoningChars: diag?.reasoningChars ?? 0,
          toolCallCount: diag?.toolCallCount ?? toolCalls.length,
          finishReason: diag?.finishReason ?? lastFinishReason,
          model: adapter.model,
          reqGen,
        });
      }

      ctx.enqueue({
        type: "LLM_DONE",
        at: ctx.clock.now(),
        turnId,
        reqGen,
        speakableChars,
        hasToolCall: false,
      });
    } catch (err) {
      if (ctx.isClosed() || ac.signal.aborted) {
        return;
      }
      emitStageError(ctx, "llm", err, {
        turnId,
        reqGen,
        preFirstToken: !releasedFirstToken,
      });
    } finally {
      // One count for each request that ends: stream end, early return or error.
      ctx.turnStore.addUsage({
        turnId,
        stage: "llm",
        adapter: adapter.name,
        model: adapter.model,
        llmRequests: 1,
        llmRequestsWithoutUsage: reportedUsage ? 0 : 1,
      });
    }
  })();
}
