/**
 * The barge-in rule of the web client, as a pure function on Silero window probabilities.
 *
 * The client stops the agent playback on `onSpeechRealStart` of `@ricky0123/vad-web`
 * (`apps/web/src/call/controller.ts`, `#handleVadSpeechRealStart`).
 * - The values of `DEFAULT_CLIENT_BARGE_IN_CONFIG` copy `DEFAULT_BARGE_IN_VAD_CONFIG` of `apps/web/src/audio/vad-detector.ts`.
 * - The rule copies `FrameProcessor.process` of `@ricky0123/vad-web` 0.0.31 (`dist/frame-processor.js`),
 *   for the frames of 512 samples (32 ms) of the `v5` model.
 * - The drift test in `barge-in-rule.test.ts` compares the values, the pinned version and the installed rule.
 */

/** The length of one frame of the client VAD, in ms (512 samples at 16 kHz). */
export const CLIENT_FRAME_MS = 32;

export interface ClientBargeInConfig {
  /** A frame is speech if its probability is this value or more. */
  readonly positiveSpeechThreshold: number;
  /** A frame counts for the redemption if its probability is less than this value. */
  readonly negativeSpeechThreshold: number;
  /** The rule fires when the run has this many ms of speech frames. A positive multiple of 32. */
  readonly minSpeechMs: number;
  /** The run stops after this many ms of frames below the negative threshold. A multiple of 32. */
  readonly redemptionMs: number;
}

export const DEFAULT_CLIENT_BARGE_IN_CONFIG: ClientBargeInConfig = {
  positiveSpeechThreshold: 0.65,
  negativeSpeechThreshold: 0.4,
  minSpeechMs: 96,
  redemptionMs: 256,
};

/** One `onSpeechRealStart` of the client: the start of the run and the end of the frame that fired. */
export interface BargeInTrigger {
  readonly startMs: number;
  readonly triggerAtMs: number;
}

function assertConfig(config: ClientBargeInConfig): void {
  const { positiveSpeechThreshold: positive, negativeSpeechThreshold: negative, minSpeechMs, redemptionMs } = config;
  if (!(positive >= 0 && positive <= 1) || !(negative >= 0) || negative > positive) {
    throw new RangeError(`Invalid thresholds: negative=${negative}, positive=${positive}`);
  }
  if (!Number.isInteger(minSpeechMs / CLIENT_FRAME_MS) || minSpeechMs <= 0) {
    throw new RangeError(`minSpeechMs must be a positive multiple of ${CLIENT_FRAME_MS}, got ${minSpeechMs}`);
  }
  if (!Number.isInteger(redemptionMs / CLIENT_FRAME_MS) || redemptionMs < 0) {
    throw new RangeError(`redemptionMs must be a multiple of ${CLIENT_FRAME_MS}, got ${redemptionMs}`);
  }
}

/**
 * Gives each `onSpeechRealStart` of the client rule for a sequence of window probabilities.
 * Window `k` covers `[32k, 32k + 32)` ms.
 */
export function clientBargeInTriggers(
  probabilities: readonly number[],
  config: ClientBargeInConfig = DEFAULT_CLIENT_BARGE_IN_CONFIG,
): BargeInTrigger[] {
  assertConfig(config);
  const minSpeechFrames = Math.floor(config.minSpeechMs / CLIENT_FRAME_MS);
  const redemptionFrames = Math.floor(config.redemptionMs / CLIENT_FRAME_MS);

  const triggers: BargeInTrigger[] = [];
  let speaking = false;
  let speechFrameCount = 0;
  let redemptionCounter = 0;
  let realStartFired = false;
  let runStartMs = 0;

  probabilities.forEach((probability, k) => {
    if (!Number.isFinite(probability)) {
      throw new RangeError(`probability must be a finite number, got ${probability} at window ${k}`);
    }
    const isSpeech = probability >= config.positiveSpeechThreshold;
    if (isSpeech) {
      speechFrameCount += 1;
      redemptionCounter = 0;
    }
    if (isSpeech && !speaking) {
      speaking = true;
      runStartMs = k * CLIENT_FRAME_MS;
    }
    // vad-web compares with `===`. The count grows by 1 for each speech frame, so it reaches the value one time.
    if (speaking && speechFrameCount === minSpeechFrames && !realStartFired) {
      realStartFired = true;
      triggers.push({ startMs: runStartMs, triggerAtMs: (k + 1) * CLIENT_FRAME_MS });
    }
    if (probability < config.negativeSpeechThreshold && speaking) {
      redemptionCounter += 1;
      if (redemptionCounter >= redemptionFrames) {
        redemptionCounter = 0;
        speechFrameCount = 0;
        speaking = false;
        realStartFired = false;
      }
    }
    if (!speaking) {
      speechFrameCount = 0;
    }
  });

  return triggers;
}
