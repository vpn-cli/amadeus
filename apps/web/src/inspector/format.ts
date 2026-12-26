/**
 * Text formats of the call inspector page. These functions are pure.
 */

/**
 * Formats a time offset as `m:ss.d` (minutes, seconds with 2 digits, tenths of a second).
 * The value is rounded down to the tenth. A value that is not finite or is less than 0 gives `0:00.0`.
 */
export function formatClock(ms: number): string {
  const value = Number.isFinite(ms) && ms >= 0 ? ms : 0;
  const tenths = Math.floor(value / 100);
  const minutes = Math.floor(tenths / 600);
  const seconds = Math.floor((tenths % 600) / 10);
  const tenth = tenths % 10;
  return `${minutes}:${String(seconds).padStart(2, "0")}.${tenth}`;
}

/**
 * Formats a JSON value with an indent of 2 spaces. `undefined`, and a value that
 * JSON.stringify cannot show (it throws or gives undefined), give `none`.
 */
export function formatJson(value: unknown): string {
  if (value === undefined) {
    return "none";
  }
  try {
    const text = JSON.stringify(value, null, 2) as string | undefined;
    return text ?? "none";
  } catch {
    return "none";
  }
}

/**
 * Formats an epoch time in milliseconds as an ISO 8601 text in UTC.
 * A value that is not finite, or that Date cannot show, gives `unknown`.
 */
export function formatIsoTime(epochMs: number): string {
  if (!Number.isFinite(epochMs)) {
    return "unknown";
  }
  const date = new Date(epochMs);
  if (Number.isNaN(date.getTime())) {
    return "unknown";
  }
  return date.toISOString();
}
