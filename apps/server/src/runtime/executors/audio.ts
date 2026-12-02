import type {
  SttEvent,
  SttSession,
  VadSegmentEvent,
} from "../../adapters/types.js";
import {
  emitStageError,
  toStageErrorDetails,
  type RuntimeExecutorContext,
} from "./context.js";

/**
 * Consumes events from the active STT session until stream end or runtime close.
 */
export function startSttReader(
  ctx: RuntimeExecutorContext,
  stt: SttSession,
): void {
  void (async () => {
    try {
      for await (const ev of stt.events) {
        if (ctx.isClosed()) {
          ctx.log.debug({ sttEvent: ev.type }, "late_stt_event_dropped");
          return;
        }
        handleSttEvent(ctx, ev);
      }
    } catch (err) {
      if (!ctx.isClosed()) {
        const details = toStageErrorDetails(err, "stt");
        ctx.enqueue({
          type: "STT_DROP",
          at: ctx.clock.now(),
          code: details.code,
          message: details.message,
        });
      }
    }
  })();
}

/**
 * Translates an STT adapter event into a reducer event and records STT timing.
 */
export function handleSttEvent(
  ctx: RuntimeExecutorContext,
  ev: SttEvent,
): void {
  const at = ctx.clock.now();
  switch (ev.type) {
    case "partial":
      ctx.enqueue({
        type: "STT_PARTIAL",
        at,
        turnId: ev.turnId,
        text: ev.text,
      });
      return;
    case "final":
      if (ev.fromFinalize) {
        ctx.turnTimer.recordSttFinal(ev.turnId, at);
      }
      ctx.enqueue({
        type: "STT_FINAL",
        at,
        turnId: ev.turnId,
        text: ev.text,
        fromFinalize: ev.fromFinalize,
      });
      return;
    case "error": {
      const turnId = ctx.getState().captureTurnId ?? undefined;
      ctx.enqueue({
        type: "STAGE_ERROR",
        at,
        ...(turnId !== undefined ? { turnId } : {}),
        stage: "stt",
        code: ev.error.code,
        message: ev.error.message,
        recoverable: ev.error.retryable,
      });
      return;
    }
  }
}

/**
 * Feeds one cached 640 B mic frame to the active VadSegmenter.
 */
export function runFeedVad(
  ctx: RuntimeExecutorContext,
  micSeq: number,
  at: number,
): void {
  const frame = ctx.getMicFrame(micSeq);
  const vad = ctx.getVadSession();
  if (!frame || !vad) {
    return;
  }
  try {
    const result = vad.feedFrame(frame, micSeq);
    if (result instanceof Promise) {
      void result.then(
        (events) => emitVadEvents(ctx, events, at),
        (err) => emitStageError(ctx, "vad", err),
      );
    } else {
      emitVadEvents(ctx, result, at);
    }
  } catch (err) {
    emitStageError(ctx, "vad", err);
  }
}

/**
 * Enqueues VAD_SPEECH_CONFIRM and VAD_END events produced by VadSegmenter.
 */
export function emitVadEvents(
  ctx: RuntimeExecutorContext,
  events: readonly VadSegmentEvent[],
  at: number,
): void {
  if (ctx.isClosed()) {
    if (events.length > 0) {
      ctx.log.debug({ count: events.length }, "late_vad_events_dropped");
    }
    return;
  }
  for (const ev of events) {
    if (ev.type === "speech_confirm") {
      ctx.enqueue({ type: "VAD_SPEECH_CONFIRM", at });
    } else {
      const turnId = ctx.getState().captureTurnId;
      if (turnId !== null) {
        ctx.enqueue({
          type: "VAD_END",
          at,
          turnId,
          t0Seq: ev.t0Seq,
          vadEndMs: ev.vadEndMs,
        });
      }
    }
  }
}

/**
 * Pushes one cached 640 B mic frame to the active STT session.
 */
export function runFeedStt(
  ctx: RuntimeExecutorContext,
  micSeq: number,
): void {
  const frame = ctx.getMicFrame(micSeq);
  const stt = ctx.getSttSession();
  if (frame && stt) {
    try {
      stt.push(frame);
    } catch (err) {
      emitStageError(ctx, "stt", err, {
        turnId: ctx.getState().captureTurnId ?? undefined,
      });
    }
  }
}

/**
 * Finalizes the current utterance on the active STT session.
 */
export function runSttFinalize(
  ctx: RuntimeExecutorContext,
  turnId: number,
): void {
  const stt = ctx.getSttSession();
  if (!stt) {
    return;
  }
  try {
    const promise = stt.finalize(turnId);
    void promise.catch((err) => {
      if (!ctx.isClosed()) {
        emitStageError(ctx, "stt", err, { turnId });
      }
    });
  } catch (err) {
    emitStageError(ctx, "stt", err, { turnId });
  }
}
