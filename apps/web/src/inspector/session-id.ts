/**
 * The session ID of the call inspector page. The page reads it from the query string
 * (for example `?session=<id>`). These functions are pure: they read no global state.
 */

/** The query key that holds the session ID. */
export const SESSION_QUERY_PARAM = "session";

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Gives the first value of the query key `session`, or null if the key is not there.
 * An empty value (`?session=`) gives an empty string. The key is case-sensitive.
 */
export function readSessionParam(search: string): string | null {
  return new URLSearchParams(search).get(SESSION_QUERY_PARAM);
}

/**
 * Tells if the full value is a UUID in the 8-4-4-4-12 hex form (case-insensitive).
 * The page sends no request for a value that is not well formed.
 */
export function isSessionIdWellFormed(value: string): boolean {
  return SESSION_ID_PATTERN.test(value);
}
