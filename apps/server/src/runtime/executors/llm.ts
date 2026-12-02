import type { LlmMessage } from "../../adapters/types.js";
import {
  emitStageError,
  getOrCreateAbortController,
  makeRequestKey,
  type RuntimeExecutorContext,
  type TurnToolContext,
} from "./context.js";

/**
 * Builds the prompt message list for a turn, including prior history and tool follow-ups.
 */
export function buildLlmMessages(
  ctx: RuntimeExecutorContext,
  turnId: number,
): readonly LlmMessage[] {
  const history = ctx.turnStore.getLlmHistory();
  const messages: LlmMessage[] = [
    { role: "system", content: ctx.systemPrompt },
    ...history,
    { role: "user", content: ctx.getState().turnUserText },
  ];
  const toolCtx = ctx.toolContexts.get(turnId);
  if (toolCtx) {
    messages.push(...toolCtx.messages);
  }
  return messages;
}

/**
 * Starts streaming an LLM completion for `(turnId, reqGen)` using the selected model.
 */
export function runStartLlm(
  ctx: RuntimeExecutorContext,
  turnId: number,
  reqGen: number,
  modelIndex: number,
): void {
  const adapter = ctx.llmAdapters[modelIndex] ?? ctx.llmAdapters[0];
  if (!adapter) {
    emitStageError(ctx, "llm", new Error("No LLM adapter configured"), {
      turnId,
      reqGen,
      preFirstToken: true,
    });
    return;
  }

  const ac = getOrCreateAbortController(ctx, turnId, reqGen);
  const toolCtx = ctx.toolContexts.get(turnId);
  const isFollowUp = toolCtx?.hasFollowUp === true;
  const messages = buildLlmMessages(ctx, turnId);
  ctx.turnTimer.recordLlmProvider(turnId, `${adapter.name}:${adapter.model}`);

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
        ctx.toolExecutor.definitions,
        ac.signal,
      );

      for await (const ev of iterable) {
        if (ctx.isClosed() || ac.signal.aborted) {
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

      if (ctx.isClosed() || ac.signal.aborted) {
        return;
      }

      const now = ctx.clock.now();
      if (toolCalls.length > 0) {
        const nextToolCtx: TurnToolContext = toolCtx ?? {
          messages: [],
          pendingCalls: new Map(),
          resultsByCallId: new Map(),
          preToolText: contentText,
          lastAssistantCalls: [],
          hasFollowUp: false,
        };
        nextToolCtx.preToolText = contentText;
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
          content: contentText.length > 0 ? contentText : null,
          tool_calls: toolCalls,
        });
        ctx.toolContexts.set(turnId, nextToolCtx);

        ctx.turnTimer.recordLlmToolCall(turnId, now, isFollowUp);
        ctx.enqueue({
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
        ctx.pendingReplyTexts.set(key, contentText);
        ctx.turnTimer.recordLlmFirstToken(turnId, now, isFollowUp);
        ctx.enqueue({ type: "LLM_FIRST_TOKEN", at: now, turnId, reqGen });
        return;
      }

      ctx.enqueue({
        type: "LLM_DONE",
        at: now,
        turnId,
        reqGen,
        speakableChars: 0,
        hasToolCall: false,
      });
    } catch (err) {
      if (ctx.isClosed() || ac.signal.aborted) {
        return;
      }
      emitStageError(ctx, "llm", err, {
        turnId,
        reqGen,
        preFirstToken: !receivedToken,
      });
    }
  })();
}
