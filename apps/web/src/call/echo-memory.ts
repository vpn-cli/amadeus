/**
 * The echo delay of the last call, for the next call in this browser. It is only a hint: the client
 * uses it to find the echo sooner, and it masks no sound without a match with the played audio.
 *
 * The local storage holds only the delay and a time: no audio and no name of a device. If the storage
 * is not available, each function does nothing and the call works as a first call.
 */
import { ECHO_MAX_DELAY_MS } from "./echo-guard.js";

const KEY = "amadeus.echo-delay";
/** The hint ends after this time. */
export const ECHO_HINT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** The stored delay, or null. */
export function readEchoDelay(nowMs: number): number | null {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) ?? "null") as {
      delay_ms?: unknown;
      at_ms?: unknown;
    } | null;
    const delayMs = stored?.delay_ms;
    const atMs = stored?.at_ms;
    if (!isNumber(delayMs) || !isNumber(atMs)) {
      return null;
    }
    const ageMs = nowMs - atMs;
    const isValid =
      delayMs >= 0 && delayMs <= ECHO_MAX_DELAY_MS && ageMs >= 0 && ageMs <= ECHO_HINT_MAX_AGE_MS;
    return isValid ? delayMs : null;
  } catch {
    return null;
  }
}

export function saveEchoDelay(delayMs: number, nowMs: number): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ delay_ms: Math.round(delayMs), at_ms: nowMs }));
  } catch {
    // No storage: the next call finds the delay again.
  }
}

export function clearEchoDelay(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // No storage, so no hint.
  }
}
