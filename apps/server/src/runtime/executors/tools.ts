import { extractKnownIdsFromToolResult } from "../../pipeline/spoken-form.js";
import type { ToolCallRef } from "../../session/types.js";
import {
  isConfirmingToolExecutor,
  previousAgentReplyOf,
  type TurnConfirmationInputs,
} from "../../tools/confirmation.js";
import { isUserTextToolExecutor } from "../../tools/user-text.js";
import {
  getOrCreateAbortController,
  type RuntimeExecutorContext,
} from "./context.js";

/**
 * The 2 inputs of the spoken-confirmation guard, read on the runtime side:
 * the last agent reply of the heard history and the user text of this turn.
 * The guard reads the heard text of an interrupted question, not its G35 note in the LLM history.
 */
export function readTurnConfirmationInputs(
  ctx: RuntimeExecutorContext,
): TurnConfirmationInputs {
  return {
    previousAgentReply: previousAgentReplyOf(ctx.turnStore.getHeardHistory()),
    userText: ctx.getState().turnUserText,
  };
}

/**
 * Executes pending tool calls for a turn in parallel and emits TOOL_RESULT events.
 * A call that needs a spoken confirmation goes to executeWithConfirmation with the guard inputs.
 * A call that uses the final text of the user turn goes to executeWithUserText with this text.
 */
export function runTools(
  ctx: RuntimeExecutorContext,
  turnId: number,
  reqGen: number,
  calls: readonly ToolCallRef[],
): void {
  const ac = getOrCreateAbortController(ctx, turnId, reqGen);
  const toolCtx = ctx.toolContexts.get(turnId);
  const timezone = ctx.getState().timezone || "UTC";
  const executor = ctx.toolExecutor;
  const confirming = isConfirmingToolExecutor(executor) ? executor : null;
  const turnInputs =
    confirming &&
    calls.some((call) => confirming.requiresConfirmation(call.name))
      ? readTurnConfirmationInputs(ctx)
      : null;
  const userTextExecutor = isUserTextToolExecutor(executor) ? executor : null;
  const userText = ctx.getState().turnUserText;

  for (const call of calls) {
    const callStart = ctx.clock.now();
    const argsJson =
      toolCtx?.pendingCalls.get(call.callId)?.argumentsJson ?? "{}";

    void (async () => {
      let ok = true;
      let errorMessage: string | undefined;
      let resultPayload: unknown;
      try {
        const toolContext = {
          sessionId: ctx.sessionId,
          timezone,
          signal: ac.signal,
        };
        if (
          confirming &&
          turnInputs &&
          confirming.requiresConfirmation(call.name)
        ) {
          resultPayload = await confirming.executeWithConfirmation(
            call.name,
            argsJson,
            toolContext,
            turnInputs,
          );
        } else if (userTextExecutor?.usesUserText(call.name)) {
          resultPayload = await userTextExecutor.executeWithUserText(
            call.name,
            argsJson,
            toolContext,
            userText,
          );
        } else {
          resultPayload = await executor.execute(call.name, argsJson, toolContext);
        }
      } catch (err) {
        if (ctx.isClosed() || ac.signal.aborted) {
          return;
        }
        ok = false;
        const message = err instanceof Error ? err.message : String(err);
        errorMessage = message;
        resultPayload = { error: message };
      }

      if (ctx.isClosed() || ac.signal.aborted) {
        return;
      }

      const doneAt = ctx.clock.now();
      const resultJson = JSON.stringify(resultPayload);
      if (ok) {
        const extractedIds = extractKnownIdsFromToolResult(resultPayload);
        if (extractedIds.length > 0) {
          let knownSet = ctx.knownIdsByTurn.get(turnId);
          if (!knownSet) {
            knownSet = new Set<string>();
            ctx.knownIdsByTurn.set(turnId, knownSet);
          }
          for (const id of extractedIds) {
            knownSet.add(id);
          }
          ctx.recordKnownOrderIds(extractedIds);
        }
      }
      if (toolCtx) {
        toolCtx.resultsByCallId.set(call.callId, {
          name: call.name,
          json: resultJson,
        });
        toolCtx.messages.push({
          role: "tool",
          tool_call_id: call.callId,
          content: resultJson,
        });
        toolCtx.hasFollowUp = true;
      }
      ctx.turnTimer.recordToolComplete(turnId, doneAt);
      ctx.enqueue({
        type: "TOOL_RESULT",
        at: doneAt,
        turnId,
        reqGen,
        callId: call.callId,
        name: call.name,
        ok,
        durationMs: Math.max(0, doneAt - callStart),
        ...(errorMessage !== undefined ? { error: errorMessage } : {}),
      });
    })();
  }
}

/**
 * Records timeout/failure status and error payloads for pending tool calls.
 */
export function runFailPendingTools(
  ctx: RuntimeExecutorContext,
  turnId: number,
  callIds: readonly string[],
  error: string,
): void {
  const toolCtx = ctx.toolContexts.get(turnId);
  const errorJson = JSON.stringify({ error });
  const now = ctx.clock.now();
  const wallNow = ctx.clock.wallNow();

  for (const callId of callIds) {
    const pending = toolCtx?.pendingCalls.get(callId);
    const name = pending?.name ?? "unknown";
    ctx.transport.sendJson({
      type: "tool_status",
      turn_id: turnId,
      name,
      phase: "failed",
    });
    ctx.turnStore.enqueueToolCall({
      turnId,
      callId,
      name,
      argsJson: pending?.argumentsJson ?? "{}",
      resultJson: errorJson,
      ok: false,
      durationMs: ctx.config.toolMs,
      createdAt: wallNow,
    });
    if (toolCtx) {
      toolCtx.resultsByCallId.set(callId, { name, json: errorJson });
      toolCtx.messages.push({
        role: "tool",
        tool_call_id: callId,
        content: errorJson,
      });
      toolCtx.hasFollowUp = true;
    }
  }
  ctx.turnTimer.recordToolComplete(turnId, now);
}
