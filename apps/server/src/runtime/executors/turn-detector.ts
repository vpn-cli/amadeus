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
import { computePrerollStartSeq, type CachedMicFrame } from "../../vad/preroll.js";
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
  return { controller: null, closed: false, errorReported: false, lastFrame: null, turnId: null };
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
 *
 * At a second speech start of the same turn, the session keeps the audio of the
 * turn and gets only the frames that it does not have. This is only for a capture
 * that started in LISTENING. The earlier audio of a playback capture can be the
 * echo of the agent, so each speech start of such a capture starts new audio.
 */
export function runStartTurnDetector(
  ctx: RuntimeExecutorContext,
  turnId: number,
): void {
  const state = ctx.turnDetectorState;
  const controller = state?.controller;
  if (!state || !controller) {
    return;
  }
  const { lastFrame } = state;
  const isResumed =
    lastFrame?.turnId === turnId && ctx.getState().captureOrigin === "listening";
  const newFrom = isResumed ? lastFrame.seq + 1 : 0;
  let entries: readonly CachedMicFrame[] = [];
  try {
    const fromSeq = computePrerollStartSeq(ctx.getLastSpeechStartSeq());
    entries = ctx.burstPrerollFrom(Math.max(fromSeq, newFrom));
  } catch {
    entries = [];
  }
  state.turnId = turnId;
  const frames = entries.map((entry) => entry.frame);
  if (isResumed) {
    controller.resumeTurn(turnId, frames);
  } else {
    controller.startTurn(turnId, frames);
  }
  const last = entries.at(-1);
  if (last !== undefined) {
    state.lastFrame = { turnId, seq: last.seq };
  }
}

/** Gives one mic frame of the turn to the detector (effect feed_stt). */
export function runFeedTurnDetector(
  ctx: RuntimeExecutorContext,
  micSeq: number,
): void {
  const state = ctx.turnDetectorState;
  if (!state?.controller) {
    return;
  }
  const frame = ctx.getMicFrame(micSeq);
  if (frame && state.controller.pushFrame(frame) && state.turnId !== null) {
    state.lastFrame = { turnId: state.turnId, seq: micSeq };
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
