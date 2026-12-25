import { AdapterError } from "../types.js";

/**
 * A failure of a turn detector. It has the stage "vad" and the code
 * "turn_detector_error" (contract proposal 2 in docs/contract-proposals.md).
 * The runtime then uses the fixed wait.
 */
export function turnDetectorError(message: string, cause?: unknown): AdapterError {
  return new AdapterError({
    stage: "vad",
    code: "turn_detector_error",
    message,
    retryable: false,
    ...(cause !== undefined ? { cause } : {}),
  });
}

/**
 * The error of a score call that stopped because its signal aborted. It is not
 * a detector failure, so it has the code "aborted".
 */
export function turnDetectorAbortError(signal: AbortSignal): AdapterError {
  return new AdapterError({
    stage: "vad",
    code: "aborted",
    message: "Turn detector score aborted",
    retryable: false,
    cause: signal.reason,
  });
}
