import { Buffer } from "node:buffer";
import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * The signed session token (contract proposal 4). This module is pure: the secret
 * and the time are parameters, so the tests need no clock and no key. The server
 * stores no token: the token text holds the expiry time, and the signature binds
 * the expiry time to the session ID.
 *
 * Token text: `v1.<E>.<S>`.
 * - <E> is the expiry time (epoch time in ms) in decimal digits, with no sign and
 *   no zero at the start.
 * - <S> is HMAC-SHA256 of `v1.<E>.<sessionId>` (UTF-8) with the UTF-8 bytes of the
 *   secret as the key, in base64url with no padding (43 characters).
 */

export const SESSION_TOKEN_VERSION = "v1";

/** The maximum length of a token text. A token of this module has 63 characters or less. */
export const SESSION_TOKEN_MAX_LENGTH = 512;

export interface CreateSessionTokenInput {
  readonly secret: string;
  readonly sessionId: string;
  readonly expiresAtMs: number;
}

export type SessionTokenFailure = "absent" | "malformed" | "bad_signature" | "expired";

export type SessionTokenCheck =
  | { readonly ok: true; readonly expiresAtMs: number }
  | { readonly ok: false; readonly reason: SessionTokenFailure };

export interface CheckSessionTokenInput {
  readonly secret: string;
  readonly sessionId: string;
  readonly token: string | undefined;
  readonly nowMs: number;
}

export interface CheckSessionDataTokenInput extends CheckSessionTokenInput {
  /** SESSION_CONNECT_TTL_MS: the life that POST /sessions adds to its time to make <E>. */
  readonly connectTtlMs: number;
  /** SESSION_DATA_TTL_MS: the life of the token for a read of call data, from the computed start time. */
  readonly dataTtlMs: number;
}

/** The form of a token text. Group 1 is <E>, group 2 is <S>. */
const TOKEN_FORM = /^v1\.(0|[1-9][0-9]{0,15})\.([A-Za-z0-9_-]{43})$/;

function sign(secret: string, expiresText: string, sessionId: string): string {
  return createHmac("sha256", secret)
    .update(`${SESSION_TOKEN_VERSION}.${expiresText}.${sessionId}`, "utf8")
    .digest("base64url");
}

/**
 * Makes the token of one session. Throws a RangeError when the secret or the
 * session ID is empty, or when expiresAtMs is not a safe integer of 0 or more.
 */
export function createSessionToken(input: CreateSessionTokenInput): string {
  const { secret, sessionId, expiresAtMs } = input;
  if (secret.length === 0) {
    throw new RangeError("The session token secret is empty.");
  }
  if (sessionId.length === 0) {
    throw new RangeError("The session ID is empty.");
  }
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs < 0) {
    throw new RangeError("expiresAtMs must be a safe integer of 0 or more.");
  }
  const expiresText = String(expiresAtMs);
  return `${SESSION_TOKEN_VERSION}.${expiresText}.${sign(secret, expiresText, sessionId)}`;
}

/**
 * Examines the form and the signature of a token for one session, but not its life.
 * The checks come in this sequence: absent, malformed, bad_signature. It does not throw.
 */
function checkSignedToken(
  input: Omit<CheckSessionTokenInput, "nowMs">,
): SessionTokenCheck {
  const { secret, sessionId, token } = input;
  if (token === undefined) {
    return { ok: false, reason: "absent" };
  }
  if (token.length > SESSION_TOKEN_MAX_LENGTH) {
    return { ok: false, reason: "malformed" };
  }
  const match = TOKEN_FORM.exec(token);
  if (match === null) {
    return { ok: false, reason: "malformed" };
  }
  const expiresText = match[1] as string;
  const signatureText = match[2] as string;
  const expiresAtMs = Number(expiresText);
  if (!Number.isSafeInteger(expiresAtMs)) {
    return { ok: false, reason: "malformed" };
  }
  if (secret.length === 0) {
    return { ok: false, reason: "bad_signature" };
  }
  // Compare the 43 characters as bytes in constant time. Both texts are ASCII, so
  // each buffer has 43 bytes. The length test only protects timingSafeEqual.
  const given = Buffer.from(signatureText, "utf8");
  const expected = Buffer.from(sign(secret, expiresText, sessionId), "utf8");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: "bad_signature" };
  }
  return { ok: true, expiresAtMs };
}

/**
 * Examines a token for one session at the time nowMs, for the /ws/voice upgrade.
 * The checks come in this sequence: absent, malformed, bad_signature, expired. The
 * signature check comes before the expiry check. The token is valid while
 * nowMs < <E>. The function does not throw.
 */
export function checkSessionToken(input: CheckSessionTokenInput): SessionTokenCheck {
  const signed = checkSignedToken(input);
  if (!signed.ok) {
    return signed;
  }
  if (input.nowMs >= signed.expiresAtMs) {
    return { ok: false, reason: "expired" };
  }
  return signed;
}

/**
 * Examines a token for one session at the time nowMs, for a route that returns call
 * data. The form and signature checks are the same as in checkSessionToken, and they
 * come first. The computed start time of the token is <E> - connectTtlMs. The token
 * is valid while nowMs <= <E> - connectTtlMs + dataTtlMs.
 *
 * The token text has no start time. Thus a change of connectTtlMs after the token
 * was made moves the computed start time of that token, and the end of its read life.
 * A time or a life that is not a finite number gives expired. The function does not throw.
 */
export function checkSessionDataToken(input: CheckSessionDataTokenInput): SessionTokenCheck {
  const signed = checkSignedToken(input);
  if (!signed.ok) {
    return signed;
  }
  const readEndMs = signed.expiresAtMs - input.connectTtlMs + input.dataTtlMs;
  // The negated form also refuses NaN: a comparison with NaN is always false.
  if (!Number.isFinite(readEndMs) || !(input.nowMs <= readEndMs)) {
    return { ok: false, reason: "expired" };
  }
  return signed;
}
