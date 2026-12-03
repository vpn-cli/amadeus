import type { ServerJsonEvent } from "@amadeus/protocol";
import type { Effect } from "../../session/types.js";
import type { RuntimeExecutorContext } from "./context.js";

export type WsEffect = Extract<
  Effect,
  | { readonly type: "close_ws" }
  | { readonly type: "send_session_ready" }
  | { readonly type: "send_state" }
  | { readonly type: "send_transcript_partial" }
  | { readonly type: "send_transcript_final" }
  | { readonly type: "send_agent_text" }
  | { readonly type: "send_tool_status" }
  | { readonly type: "send_turn_metrics" }
  | { readonly type: "send_error" }
  | { readonly type: "send_call_ended" }
  | { readonly type: "log" }
>;

/**
 * Executes outbound WebSocket JSON, close, telemetry, and structured logging effects.
 */
export function executeWsEffect(
  ctx: RuntimeExecutorContext,
  effect: WsEffect,
): void {
  switch (effect.type) {
    case "close_ws":
      if (ctx.isLastSilentEnd()) {
        ctx.audioSink.dropAll();
        ctx.deferredEndJson.length = 0;
      } else {
        ctx.audioSink.drainUnpaced();
        for (const msg of ctx.deferredEndJson.splice(0)) {
          ctx.transport.sendJson(msg);
        }
      }
      ctx.transport.close(effect.code, ctx.getEndReason() ?? "closed");
      return;

    case "send_session_ready":
      ctx.transport.sendJson({
        type: "session_ready",
        session_id: effect.sessionId,
        protocol_version: 1,
        timezone: effect.timezone,
      });
      return;

    case "send_state": {
      const msg: ServerJsonEvent = { type: "state", state: effect.state };
      if (
        effect.state === "ENDED" &&
        !ctx.isLastSilentEnd() &&
        ctx.audioSink.hasPending()
      ) {
        ctx.deferredEndJson.push(msg);
      } else {
        ctx.transport.sendJson(msg);
      }
      return;
    }

    case "send_transcript_partial":
      ctx.transport.sendJson({
        type: "transcript_partial",
        turn_id: effect.turnId,
        text: effect.text,
      });
      return;

    case "send_transcript_final":
      ctx.transport.sendJson({
        type: "transcript_final",
        turn_id: effect.turnId,
        text: effect.text,
      });
      return;

    case "send_agent_text":
      ctx.transport.sendJson({
        type: "agent_text",
        turn_id: effect.turnId,
        sentence_idx: effect.idx,
        text: effect.text,
      });
      return;

    case "send_tool_status":
      ctx.transport.sendJson({
        type: "tool_status",
        turn_id: effect.turnId,
        name: effect.name,
        phase: effect.phase,
      });
      return;

    case "send_turn_metrics": {
      const metrics = ctx.turnTimer.buildMetrics(
        effect.turnId,
        effect.outcome,
        effect.interrupted,
      );
      const sinkTel = ctx.audioSink.getTelemetry();
      const wsRttMs = ctx.turnTimer.getWsRttMs(ctx.config.wsRttCapMs);
      ctx.log.debug(
        {
          turnId: effect.turnId,
          wsRttMs,
          wsBufferedAmount: sinkTel.bufferedAmount,
          maxWsBufferedAmount: sinkTel.maxBufferedAmount,
        },
        "turn_telemetry",
      );
      ctx.transport.sendJson({
        type: "turn_metrics",
        ...metrics,
      });
      return;
    }

    case "send_error":
      ctx.transport.sendJson({
        type: "error",
        code: effect.code,
        stage: effect.stage,
        message: effect.message,
        recoverable: effect.recoverable,
      });
      return;

    case "send_call_ended": {
      ctx.setEndReason(effect.reason);
      const msg: ServerJsonEvent = {
        type: "call_ended",
        reason: effect.reason,
      };
      if (!ctx.isLastSilentEnd() && ctx.audioSink.hasPending()) {
        ctx.deferredEndJson.push(msg);
      } else {
        ctx.transport.sendJson(msg);
      }
      return;
    }

    case "log": {
      const llmEmptyDetails =
        effect.event === "llm_empty" && effect.turnId !== undefined
          ? ctx.llmEmptyDiagnostics.get(effect.turnId)
          : undefined;
      if (llmEmptyDetails !== undefined && effect.turnId !== undefined) {
        ctx.llmEmptyDiagnostics.delete(effect.turnId);
      }
      ctx.log[effect.level](
        {
          event: effect.event,
          ...(effect.turnId !== undefined ? { turnId: effect.turnId } : {}),
          ...(effect.details ?? {}),
          ...(llmEmptyDetails ?? {}),
        },
        effect.event,
      );
      return;
    }
  }
}
