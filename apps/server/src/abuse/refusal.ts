/**
 * The fixed refusals of the abuse guard. Each refusal is an HTTP response with a
 * fixed status and the body { error, message }, in the form of POST /sessions.
 */

export type AbuseErrorCode =
  | "origin_not_allowed"
  | "rate_limited"
  | "too_many_sessions"
  | "daily_limit_reached"
  | "invalid_session_token";

export interface AbuseRefusal {
  readonly status: 401 | 403 | 429 | 503;
  readonly error: AbuseErrorCode;
  readonly message: string;
}

export const REFUSALS: Readonly<Record<AbuseErrorCode, AbuseRefusal>> = Object.freeze({
  origin_not_allowed: Object.freeze({
    status: 403,
    error: "origin_not_allowed",
    message: "This origin is not allowed.",
  }),
  rate_limited: Object.freeze({
    status: 429,
    error: "rate_limited",
    message: "Too many requests from this address. Try again later.",
  }),
  too_many_sessions: Object.freeze({
    status: 503,
    error: "too_many_sessions",
    message: "All call slots are in use. Try again later.",
  }),
  daily_limit_reached: Object.freeze({
    status: 503,
    error: "daily_limit_reached",
    message: "The daily call limit is reached. Try again after 00:00 UTC.",
  }),
  invalid_session_token: Object.freeze({
    status: 401,
    error: "invalid_session_token",
    message: "The session token is absent or not valid.",
  }),
});

/** Returns the JSON body of a refusal: exactly the 2 keys error and message. */
export function refusalBody(refusal: AbuseRefusal): { error: AbuseErrorCode; message: string } {
  return { error: refusal.error, message: refusal.message };
}
