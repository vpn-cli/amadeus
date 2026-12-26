import type {
  SttEvent,
  VadSegmenter,
  VadSession,
} from "../../adapters/types.js";
import {
  NO_TURN_SCORE,
  PolicyVadSegmenter,
  type TurnScoreSource,
} from "../../vad/policy-segmenter.js";
import { computePrerollStartSeq } from "../../vad/preroll.js";
import { TurnDetectorController } from "../turn-detector-controller.js";
import type {
  RuntimeExecutorContext,
  TurnDetectionOptions,
  TurnDetectorRuntimeState,
} from "./context.js";

/**
 * The executors of the turn detector stage. Each function does nothing if the
 * runtime has no turnDetection option (the path with no detector).
 */

/** Makes the turn detector state of a call. */
export function createTurnDetectorState(): TurnDetectorRuntimeState {
  return { controller: null, closed: false, errorReported: false };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Stores the first detector failure of the call as one error (stage vad, code
 * turn_detector_error) and writes one warn log line. It sends no STAGE_ERROR
 * event and no error event to the client: the call continues with the fixed wait.
 */
export function reportTurnDetectorError(
  ctx: RuntimeExecutorContext,
  turnId: number | null,
  message: string,
): void {
  const state = ctx.turnDetectorState;
  if (!state || state.errorReported) {
    return;
  }
  state.errorReported = true;
  ctx.log.warn(
    { turnId, detector: ctx.turnDetection?.detector.name, message },
    "turn_detector_error",
  );
  if (ctx.isClosed()) {
    return;
  }
  ctx.turnStore.persistError({
    turnId,
    stage: "vad",
    code: "turn_detector_error",
    message,
    recoverable: true,
    at: ctx.clock.wallNow(),
  });
}

/**
 * Opens the detector session of the call exactly 1 time, with no second try.
 * The promise never rejects. It gives the controller of the call, or
 * NO_TURN_SCORE after a failed open or after the call end.
 */
export function openTurnDetector(
  ctx: RuntimeExecutorContext,
): Promise<TurnScoreSource> {
  const td = ctx.turnDetection;
  const state = ctx.turnDetectorState;
  if (!td || !state) {
    return Promise.resolve(NO_TURN_SCORE);
  }
  return Promise.resolve()
    .then(() => td.detector.open())
    .then(
      (session): TurnScoreSource => {
        if (state.closed || ctx.isClosed() || ctx.isProvidersClosed()) {
          state.closed = true;
          void Promise.resolve()
            .then(() => session.close())
            .catch(() => {});
          return NO_TURN_SCORE;
        }
        const controller = new TurnDetectorController({
          session,
          audio: td.detector.capabilities.audio,
          scoreTimeoutMs: td.scoreTimeoutMs,
          clock: ctx.clock,
          scheduler: ctx.scheduler,
          turnTimer: ctx.turnTimer,
          onError: (report) =>
            reportTurnDetectorError(ctx, report.turnId, report.message),
        });
        state.controller = controller;
        return controller;
      },
      (err: unknown): TurnScoreSource => {
        if (!state.closed && !ctx.isClosed()) {
          reportTurnDetectorError(ctx, null, errorMessage(err));
        }
        return NO_TURN_SCORE;
      },
    );
}

/**
 * Opens the VAD session of the call and makes the policy segmenter. The
 * segmenter gets the score source when the detector open is complete.
 */
export async function openPolicyVadSegmenter(
  td: TurnDetectionOptions,
  scoreSource: Promise<TurnScoreSource>,
): Promise<VadSegmenter> {
  const [vadSession, source]: [VadSession, TurnScoreSource] =
    await Promise.all([td.vadAdapter.open(), scoreSource]);
  try {
    return new PolicyVadSegmenter({
      vadSession,
      policy: td.policy,
      scoreSource: source,
    });
  } catch (err) {
    await vadSession.close().catch(() => {});
    throw err;
  }
}

/**
 * Starts the detector turn (effect burst_stt_preroll). The detector gets the
 * same pre-roll frames as the STT session, also if no STT session is open.
 */
export function runStartTurnDetector(
  ctx: RuntimeExecutorContext,
  turnId: number,
): void {
  const controller = ctx.turnDetectorState?.controller;
  if (!controller) {
    return;
  }
  let frames: Uint8Array[] = [];
  try {
    const fromSeq = computePrerollStartSeq(ctx.getLastSpeechStartSeq());
    frames = ctx.burstPrerollFrom(fromSeq).map((entry) => entry.frame);
  } catch {
    frames = [];
  }
  controller.startTurn(turnId, frames);
}

/** Gives one mic frame of the turn to the detector (effect feed_stt). */
export function runFeedTurnDetector(
  ctx: RuntimeExecutorContext,
  micSeq: number,
): void {
  const controller = ctx.turnDetectorState?.controller;
  if (!controller) {
    return;
  }
  const frame = ctx.getMicFrame(micSeq);
  if (frame) {
    controller.pushFrame(frame);
  }
}

/** Gives one STT event to the detector: the transcript of the score input. */
export function runTurnDetectorSttEvent(
  ctx: RuntimeExecutorContext,
  ev: SttEvent,
): void {
  ctx.turnDetectorState?.controller?.onSttEvent(ev);
}

/** Aborts the open score call of a turn (effect abort_turn). */
export function runAbortTurnDetector(
  ctx: RuntimeExecutorContext,
  turnId: number,
): void {
  ctx.turnDetectorState?.controller?.abortTurn(turnId);
}

/**
 * Closes the detector session of the call. It is idempotent: the session
 * closes exactly 1 time. A session that opens after this call closes at once.
 */
export function closeTurnDetector(ctx: RuntimeExecutorContext): void {
  const state = ctx.turnDetectorState;
  if (!state) {
    return;
  }
  state.closed = true;
  const controller = state.controller;
  if (controller) {
    void controller.close().catch(() => {});
  }
}
