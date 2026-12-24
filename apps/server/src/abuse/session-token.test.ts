import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  SESSION_TOKEN_MAX_LENGTH,
  SESSION_TOKEN_VERSION,
  checkSessionToken,
  createSessionToken,
} from "./session-token.js";

const SECRET = "0123456789abcdef0123456789abcdef";
const OTHER_SECRET = "fedcba9876543210fedcba9876543210";
const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_SESSION_ID = "22222222-2222-4222-8222-222222222222";
const EXPIRES_AT_MS = 1_700_000_060_000;
const SIGNATURE = "aMXdVZLD13KZcP_UrOb-iumDBYLEA1e1KkwctasOUHg";
const KNOWN_TOKEN = `v1.1700000060000.${SIGNATURE}`;
const TOKEN_FORM = /^v1\.(0|[1-9][0-9]{0,15})\.[A-Za-z0-9_-]{43}$/;

function checkAt(
  token: string | undefined,
  nowMs: number,
  options: { secret?: string; sessionId?: string } = {},
) {
  return checkSessionToken({
    secret: options.secret ?? SECRET,
    sessionId: options.sessionId ?? SESSION_ID,
    token,
    nowMs,
  });
}

describe("createSessionToken", () => {
  it("gives the known answer of node:crypto HMAC-SHA256", () => {
    expect(SESSION_TOKEN_VERSION).toBe("v1");
    expect(
      createSessionToken({ secret: SECRET, sessionId: SESSION_ID, expiresAtMs: EXPIRES_AT_MS }),
    ).toBe(KNOWN_TOKEN);
  });

  it("signs the text v1.<E>.<sessionId> with the secret as the key", () => {
    const expected = createHmac("sha256", SECRET)
      .update(`v1.${EXPIRES_AT_MS}.${SESSION_ID}`, "utf8")
      .digest("base64url");
    expect(expected).toBe(SIGNATURE);
  });

  it("writes the expiry time 0 as 0", () => {
    const token = createSessionToken({ secret: SECRET, sessionId: SESSION_ID, expiresAtMs: 0 });
    expect(token.startsWith("v1.0.")).toBe(true);
    expect(token).toMatch(TOKEN_FORM);
  });

  it("makes short, URL-safe tokens of the token form", () => {
    const inputs = [
      { secret: SECRET, sessionId: SESSION_ID, expiresAtMs: 1 },
      { secret: SECRET, sessionId: SESSION_ID, expiresAtMs: Number.MAX_SAFE_INTEGER },
      { secret: "k".repeat(500), sessionId: "s".repeat(2000), expiresAtMs: 42 },
      { secret: OTHER_SECRET, sessionId: "é ü/?#&=%+", expiresAtMs: 99 },
    ];
    for (const input of inputs) {
      const token = createSessionToken(input);
      expect(token.length).toBeLessThanOrEqual(SESSION_TOKEN_MAX_LENGTH);
      expect(token).toMatch(TOKEN_FORM);
      expect(encodeURIComponent(token)).toBe(token);
    }
    expect(SESSION_TOKEN_MAX_LENGTH).toBe(512);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "throws a RangeError for expiresAtMs %s",
    (expiresAtMs) => {
      expect(() =>
        createSessionToken({ secret: SECRET, sessionId: SESSION_ID, expiresAtMs }),
      ).toThrow(RangeError);
    },
  );

  it("throws a RangeError for an empty secret or an empty session ID", () => {
    expect(() =>
      createSessionToken({ secret: "", sessionId: SESSION_ID, expiresAtMs: EXPIRES_AT_MS }),
    ).toThrow(RangeError);
    expect(() =>
      createSessionToken({ secret: SECRET, sessionId: "", expiresAtMs: EXPIRES_AT_MS }),
    ).toThrow(RangeError);
  });
});

describe("checkSessionToken", () => {
  it("accepts a valid token before its expiry time", () => {
    expect(checkAt(KNOWN_TOKEN, EXPIRES_AT_MS - 1)).toEqual({ ok: true, expiresAtMs: EXPIRES_AT_MS });
    expect(checkAt(KNOWN_TOKEN, 0)).toEqual({ ok: true, expiresAtMs: EXPIRES_AT_MS });
  });

  it("refuses the token from the first ms after its life", () => {
    expect(checkAt(KNOWN_TOKEN, EXPIRES_AT_MS)).toEqual({ ok: false, reason: "expired" });
    expect(checkAt(KNOWN_TOKEN, EXPIRES_AT_MS + 1)).toEqual({ ok: false, reason: "expired" });
  });

  it("gives absent for no token", () => {
    expect(checkAt(undefined, EXPIRES_AT_MS - 1)).toEqual({ ok: false, reason: "absent" });
  });

  it.each([
    ["the empty text", ""],
    ["a word", "abc"],
    ["the version only", "v1"],
    ["no signature part", "v1.1700000060000"],
    ["an empty signature", "v1.1700000060000."],
    ["a different version", `v2.1700000060000.${SIGNATURE}`],
    ["an upper-case version", `V1.1700000060000.${SIGNATURE}`],
    ["a negative expiry", `v1.-1.${SIGNATURE}`],
    ["an exponent", `v1.1e3.${SIGNATURE}`],
    ["a zero at the start", `v1.01700000060000.${SIGNATURE}`],
    ["44 signature characters", `${KNOWN_TOKEN}x`],
    ["a '+' in the signature", `v1.1700000060000.${SIGNATURE.slice(0, 42)}+`],
    ["a '/' in the signature", `v1.1700000060000.${SIGNATURE.slice(0, 42)}/`],
    ["padding", `v1.1700000060000.${SIGNATURE}=`],
    ["a fourth part", `${KNOWN_TOKEN}.x`],
    ["a space at the start", ` ${KNOWN_TOKEN}`],
    ["a space at the end", `${KNOWN_TOKEN} `],
    ["an expiry above MAX_SAFE_INTEGER", `v1.9007199254740992.${SIGNATURE}`],
    ["17 expiry digits", `v1.12345678901234567.${SIGNATURE}`],
    ["600 signature characters", `v1.1700000060000.${"a".repeat(600)}`],
    ["a very long text", "v".repeat(100_000)],
  ])("gives malformed for %s, with no throw", (_name, token) => {
    expect(checkAt(token, EXPIRES_AT_MS - 1)).toEqual({ ok: false, reason: "malformed" });
  });

  it("refuses a wrong signature", () => {
    const firstChanged = `v1.1700000060000.b${SIGNATURE.slice(1)}`;
    const lastChanged = "v1.1700000060000.aMXdVZLD13KZcP_UrOb-iumDBYLEA1e1KkwctasOUHh";
    expect(checkAt(firstChanged, EXPIRES_AT_MS - 1)).toEqual({ ok: false, reason: "bad_signature" });
    expect(checkAt(lastChanged, EXPIRES_AT_MS - 1)).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("refuses a changed expiry time with the old signature", () => {
    expect(checkAt(`v1.1700000060001.${SIGNATURE}`, EXPIRES_AT_MS - 1)).toEqual({
      ok: false,
      reason: "bad_signature",
    });
  });

  it("does the signature check before the expiry check", () => {
    const lastChanged = `v1.1700000060000.${SIGNATURE.slice(0, 42)}h`;
    expect(checkAt(lastChanged, 1_700_000_060_005)).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("refuses a wrong secret", () => {
    expect(checkAt(KNOWN_TOKEN, EXPIRES_AT_MS - 1, { secret: OTHER_SECRET })).toEqual({
      ok: false,
      reason: "bad_signature",
    });
    const otherToken = createSessionToken({
      secret: OTHER_SECRET,
      sessionId: SESSION_ID,
      expiresAtMs: EXPIRES_AT_MS,
    });
    expect(checkAt(otherToken, EXPIRES_AT_MS - 1)).toEqual({ ok: false, reason: "bad_signature" });
    expect(checkAt(otherToken, EXPIRES_AT_MS - 1, { secret: OTHER_SECRET })).toEqual({
      ok: true,
      expiresAtMs: EXPIRES_AT_MS,
    });
  });

  it("refuses a token of a different session", () => {
    expect(checkAt(KNOWN_TOKEN, EXPIRES_AT_MS - 1, { sessionId: OTHER_SESSION_ID })).toEqual({
      ok: false,
      reason: "bad_signature",
    });
    const otherToken = createSessionToken({
      secret: SECRET,
      sessionId: OTHER_SESSION_ID,
      expiresAtMs: EXPIRES_AT_MS,
    });
    expect(checkAt(otherToken, EXPIRES_AT_MS - 1)).toEqual({ ok: false, reason: "bad_signature" });
    expect(checkAt(otherToken, EXPIRES_AT_MS - 1, { sessionId: OTHER_SESSION_ID })).toEqual({
      ok: true,
      expiresAtMs: EXPIRES_AT_MS,
    });
  });

  it("gives bad_signature for an empty secret, also for a token signed with an empty key", () => {
    const emptyKeySignature = createHmac("sha256", "")
      .update(`v1.1700000060000.${SESSION_ID}`, "utf8")
      .digest("base64url");
    const token = `v1.1700000060000.${emptyKeySignature}`;
    expect(checkAt(token, EXPIRES_AT_MS - 1, { secret: "" })).toEqual({
      ok: false,
      reason: "bad_signature",
    });
    expect(checkAt(KNOWN_TOKEN, EXPIRES_AT_MS - 1, { secret: "" })).toEqual({
      ok: false,
      reason: "bad_signature",
    });
  });

  it("accepts each token that createSessionToken makes, in its life", () => {
    for (const expiresAtMs of [1, 1_000, EXPIRES_AT_MS, Number.MAX_SAFE_INTEGER]) {
      const token = createSessionToken({ secret: SECRET, sessionId: SESSION_ID, expiresAtMs });
      expect(checkAt(token, expiresAtMs - 1)).toEqual({ ok: true, expiresAtMs });
      expect(checkAt(token, expiresAtMs)).toEqual({ ok: false, reason: "expired" });
    }
  });
});
