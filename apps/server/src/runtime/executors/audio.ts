import type {
  SttEvent,
  SttSession,
  VadSegmentEvent,
} from "../../adapters/types.js";
import { isUsageQuantity, UnitUsage } from "../../usage/unit-usage.js";
import { computePrerollStartSeq, MIC_FRAME_MS } from "../../vad/preroll.js";
import {
  emitStageError,
  toStageErrorDetails,
  type RuntimeExecutorContext,
} from "./context.js";
import { runTurnDetectorSttEvent } from "./turn-detector.js";

/**
 * The turn id of the last `runBurstSttPreroll` call of each runtime context.
 * `runFeedStt` adds its STT audio to this turn. A WeakMap keeps the context
 * type unchanged and frees the entry with the context.
 */
const sttUsageTurnByContext = new WeakMap<RuntimeExecutorContext, number>();

/**
 * The STT usage unit of each turn id of each runtime context. A WeakMap keeps
 * the context type unchanged and frees the units with the context.
 */
const sttUsageUnitsByContext = new WeakMap<
  RuntimeExecutorContext,
  Map<number, UnitUsage>
>();

function getSttUsageUnit(
  ctx: RuntimeExecutorContext,
  turnId: number,
): UnitUsage {
  let units = sttUsageUnitsByContext.get(ctx);
  if (!units) {
    units = new Map();
    sttUsageUnitsByContext.set(ctx, units);
  }
  let unit = units.get(turnId);
  if (!unit) {
    unit = new UnitUsage();
    units.set(turnId, unit);
  }
  return unit;
}

/**
 * Adds STT audio of one turn to the turn store. Changes memory only.
 * After the first adapter report of the turn, the pipeline count adds nothing.
 */
function addSttAudioUsage(
  ctx: RuntimeExecutorContext,
  turnId: number,
  frameCount: number,
): void {
  if (frameCount <= 0) {
    return;
  }
  const unit = getSttUsageUnit(ctx, turnId);
  if (unit.source === "adapter") {
    return;
  }
  ctx.turnStore.addUsage({
    turnId,
    stage: "stt",
    adapter: ctx.sttAdapter.name,
    model: "",
    sttAudioMs: unit.addPipelineCount(frameCount * MIC_FRAME_MS),
  });
}

/**
 * Stores the STT audio that the adapter reported for one turn. The last
 * report is the value of the turn: it replaces the pipeline count and each
 * earlier report. A value that is not a usage quantity is ignored.
 * Changes memory only.
 */
function addSttReportedUsage(
  ctx: RuntimeExecutorContext,
  turnId: number,
  audioMs: unknown,
): void {
  if (!isUsageQuantity(audioMs)) {
    return;
  }
  ctx.turnStore.addUsage({
    turnId,
    stage: "stt",
    adapter: ctx.sttAdapter.name,
    model: "",
    sttAudioMs: getSttUsageUnit(ctx, turnId).addReport(audioMs),
    sttSource: "adapter",
  });
}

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
  runTurnDetectorSttEvent(ctx, ev);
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
      if (ev.usage !== undefined) {
        addSttReportedUsage(ctx, ev.turnId, ev.usage.audioMs);
      }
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

const ECHO_VOICED_THRESHOLD_MS = 250;

/**
 * Enqueues VAD_SPEECH_CONFIRM, VAD_END, and provisional echo carry-over
 * VOICED_AFTER_REF events produced during frame processing.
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
  let hasSpeechEnd = false;
  for (const ev of events) {
    if (ev.type === "speech_confirm") {
      ctx.setLastSpeechStartSeq(ev.startSeq);
      ctx.enqueue({
        type: "VAD_SPEECH_CONFIRM",
        at,
        onsetMs: (ev.seq - ev.startSeq) * MIC_FRAME_MS,
      });
    } else {
      hasSpeechEnd = true;
      ctx.setEchoRefAt(null);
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

  if (!hasSpeechEnd) {
    const echoRefAt = ctx.getEchoRefAt();
    if (echoRefAt !== null) {
      const st = ctx.getState();
      if (st.echoSuspect && st.captureTurnId !== null && st.speechInProgress) {
        const voicedAfterMs = at - echoRefAt;
        if (voicedAfterMs >= ECHO_VOICED_THRESHOLD_MS) {
          ctx.setEchoRefAt(null);
          ctx.enqueue({
            type: "VOICED_AFTER_REF",
            at,
            captureTurnId: st.captureTurnId,
            voicedAfterMs,
          });
        }
      }
    }
  }
}

/**
 * Opens an STT turn and bursts buffered `(start - 100 ms)..confirm` pre-roll
 * frames from the ring into the STT session.
 */
export function runBurstSttPreroll(
  ctx: RuntimeExecutorContext,
  turnId: number,
): void {
  sttUsageTurnByContext.set(ctx, turnId);
  const stt = ctx.getSttSession();
  if (!stt) {
    return;
  }
  const startSeq = ctx.getLastSpeechStartSeq();
  const fromSeq = computePrerollStartSeq(startSeq);
  const frames = ctx.burstPrerollFrom(fromSeq);
  let pushedFrames = 0;
  try {
    stt.startTurn(turnId);
    for (const entry of frames) {
      stt.push(entry.frame);
      pushedFrames += 1;
    }
  } catch (err) {
    emitStageError(ctx, "stt", err, { turnId });
  }
  addSttAudioUsage(ctx, turnId, pushedFrames);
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
      return;
    }
    const usageTurnId =
      sttUsageTurnByContext.get(ctx) ?? ctx.getState().captureTurnId;
    if (usageTurnId !== null) {
      addSttAudioUsage(ctx, usageTurnId, 1);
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
