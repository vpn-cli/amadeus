import { extractOrderIdsFromUserText } from "../../pipeline/order-intent.js";
import { toSpokenForm } from "../../pipeline/spoken-form.js";
import { GOODBYE_CLIP_TEXT } from "../../session/reducer-helpers.js";
import type { Effect } from "../../session/types.js";
import { AGENT_ERROR_CLIP_TEXT, selectFallbackClipVariant } from "../fallback-clip.js";
import type { RuntimeExecutorContext } from "./context.js";

export const FALLBACK_CLIP_TEXT = "Sorry, I didn't catch that, could you repeat?";

const CLIP_TEXT: Readonly<Record<"fallback" | "goodbye", string>> = {
  fallback: FALLBACK_CLIP_TEXT,
  goodbye: GOODBYE_CLIP_TEXT,
};

export type StoreEffect = Extract<
  Effect,
  | { readonly type: "upsert_user_turn" }
  | { readonly type: "commit_agent_turn" }
  | { readonly type: "store_clip_turn" }
  | { readonly type: "enqueue_tool_call" }
  | { readonly type: "flush_turn_metrics" }
  | { readonly type: "persist_error" }
  | { readonly type: "persist_session_end" }
>;

/**
 * Executes turn, tool-call, metrics, error, and session persistence effects.
 */
export function executeStoreEffect(
  ctx: RuntimeExecutorContext,
  effect: StoreEffect,
): void {
  switch (effect.type) {
    case "upsert_user_turn": {
      const userOrderIds = extractOrderIdsFromUserText(effect.text);
      if (userOrderIds.length > 0) {
        ctx.recordKnownOrderIds(userOrderIds);
      }
      ctx.turnStore.upsertUserTurn(
        effect.turnId,
        effect.text,
        ctx.clock.wallNow(),
      );
      return;
    }

    case "commit_agent_turn": {
      const knownIds = Array.from(ctx.knownIdsByTurn.get(effect.turnId) ?? []);
      const spokenText =
        effect.text.length > 0
          ? toSpokenForm(effect.text, knownIds).spoken
          : null;
      ctx.turnStore.commitAgentTurn({
        turnId: effect.turnId,
        text: effect.text,
        spokenText,
        ackText: effect.ackText,
        replyText: effect.replyText,
        playedMs: effect.playedMs,
        interrupted: effect.interrupted,
        heardEstimated: effect.heardEstimated,
        createdAt: ctx.clock.wallNow(),
        ...(effect.continues !== undefined ? { continues: effect.continues } : {}),
      });
      return;
    }

    case "store_clip_turn":
      ctx.turnStore.storeClipTurn({
        turnId: effect.turnId,
        clip: effect.clip,
        text:
          effect.clip === "fallback" &&
          selectFallbackClipVariant(effect.fallbackCause, ctx.agentErrorClip) ===
            "agent_error"
            ? AGENT_ERROR_CLIP_TEXT
            : CLIP_TEXT[effect.clip],
        createdAt: ctx.clock.wallNow(),
      });
      return;

    case "enqueue_tool_call": {
      const toolCtx = ctx.toolContexts.get(effect.turnId);
      const callInfo = toolCtx?.pendingCalls.get(effect.callId);
      const resInfo = toolCtx?.resultsByCallId.get(effect.callId);
      ctx.turnStore.enqueueToolCall({
        turnId: effect.turnId,
        callId: effect.callId,
        name: effect.name,
        argsJson: callInfo?.argumentsJson ?? "{}",
        resultJson:
          resInfo?.json ??
          (effect.error ? JSON.stringify({ error: effect.error }) : "{}"),
        ok: effect.ok,
        durationMs: effect.durationMs,
        createdAt: ctx.clock.wallNow(),
      });
      return;
    }

    case "flush_turn_metrics": {
      const metrics = ctx.turnTimer.buildMetrics(
        effect.turnId,
        effect.outcome,
        effect.interrupted,
        effect.nullT0Seq !== undefined
          ? { nullT0Seq: effect.nullT0Seq }
          : undefined,
      );
      ctx.turnStore.flushTurnMetrics(
        metrics,
        effect.excludeFromHistory !== undefined
          ? { excludeFromHistory: effect.excludeFromHistory }
          : undefined,
      );
      ctx.toolContexts.delete(effect.turnId);
      return;
    }

    case "persist_error":
      ctx.turnStore.persistError({
        turnId: effect.turnId,
        stage: effect.stage,
        code: effect.code,
        message: effect.message,
        recoverable: effect.recoverable,
        at: ctx.clock.wallNow(),
      });
      return;

    case "persist_session_end":
      ctx.setEndReason(effect.reason);
      ctx.turnStore.persistSessionEnd(effect.reason, ctx.clock.wallNow());
      return;
  }
}
