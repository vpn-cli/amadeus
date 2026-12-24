import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { checkSessionToken, createSessionToken } from "./session-token.js";

const SECRET = "0123456789abcdef0123456789abcdef";
const SECRET_2 = "fedcba9876543210fedcba9876543210";
const SID = "11111111-1111-4111-8111-111111111111";
const SID_2 = "22222222-2222-4222-8222-222222222222";
const E = "1700000060000";
const EXPIRES = 1_700_000_060_000;
const S = "aMXdVZLD13KZcP_UrOb-iumDBYLEA1e1KkwctasOUHg";
const KNOWN = `v1.${E}.${S}`;
const FORM = /^v1\.(0|[1-9][0-9]{0,15})\.[A-Za-z0-9_-]{43}$/;

function check(token: string | undefined, nowMs: number, secret = SECRET, sessionId = SID) {
  return checkSessionToken({ secret, sessionId, token, nowMs });
}

describe("verify S2: createSessionToken and checkSessionToken", () => {
  it("verify S2: the known answer", () => {
    const token = createSessionToken({ secret: SECRET, sessionId: SID, expiresAtMs: EXPIRES });
    expect(token).toBe(KNOWN);
    expect(token).toHaveLength(60);
  });

  it("verify S2: a valid token is accepted before its expiry and refused from the expiry time", () => {
    expect(check(KNOWN, EXPIRES - 1)).toEqual({ ok: true, expiresAtMs: EXPIRES });
    expect(check(KNOWN, EXPIRES)).toEqual({ ok: false, reason: "expired" });
    expect(check(KNOWN, EXPIRES + 1)).toEqual({ ok: false, reason: "expired" });
  });

  it("verify S2: an absent token gives absent", () => {
    expect(check(undefined, EXPIRES - 1)).toEqual({ ok: false, reason: "absent" });
  });

  const malformed: ReadonlyArray<readonly [string, string]> = [
    ["empty", ""],
    ["abc", "abc"],
    ["v1", "v1"],
    ["v1.E", `v1.${E}`],
    ["v1.E.", `v1.${E}.`],
    ["v2.E.S", `v2.${E}.${S}`],
    ["V1.E.S", `V1.${E}.${S}`],
    ["v1.-1.S", `v1.-1.${S}`],
    ["v1.1e3.S", `v1.1e3.${S}`],
    ["v1.0E.S", `v1.0${E}.${S}`],
    ["v1.E.S + x", `${KNOWN}x`],
    ["42 signature characters + '+'", `v1.${E}.${S.slice(0, 42)}+`],
    ["v1.E.S.x", `${KNOWN}.x`],
    ["a space at the start", ` ${KNOWN}`],
    ["a space at the end", `${KNOWN} `],
    ["E larger than MAX_SAFE_INTEGER", `v1.9007199254740992.${S}`],
    ["600 signature characters", `v1.${E}.${"a".repeat(600)}`],
  ];

  it.each(malformed)("verify S2: malformed text (%s) gives malformed with no throw", (_name, token) => {
    expect(check(token, EXPIRES - 1)).toEqual({ ok: false, reason: "malformed" });
  });

  it("verify S2: a changed signature gives bad_signature", () => {
    const first = S[0] === "a" ? "b" : "a";
    expect(check(`v1.${E}.${first}${S.slice(1)}`, EXPIRES - 1)).toEqual({
      ok: false,
      reason: "bad_signature",
    });
    expect(check("v1.1700000060000.aMXdVZLD13KZcP_UrOb-iumDBYLEA1e1KkwctasOUHh", EXPIRES - 1)).toEqual({
      ok: false,
      reason: "bad_signature",
    });
    expect(check(`v1.1700000060001.${S}`, EXPIRES - 1)).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("verify S2: the signature check comes before the expiry check", () => {
    const changed = `v1.${E}.${S.slice(0, 42)}h`;
    expect(check(changed, 1_700_000_060_005)).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("verify S2: a wrong secret gives bad_signature", () => {
    expect(check(KNOWN, EXPIRES - 1, SECRET_2)).toEqual({ ok: false, reason: "bad_signature" });
    const other = createSessionToken({ secret: SECRET_2, sessionId: SID, expiresAtMs: EXPIRES });
    expect(check(other, EXPIRES - 1, SECRET)).toEqual({ ok: false, reason: "bad_signature" });
    expect(check(other, EXPIRES - 1, SECRET_2)).toEqual({ ok: true, expiresAtMs: EXPIRES });
  });

  it("verify S2: a token of a different session gives bad_signature", () => {
    expect(check(KNOWN, EXPIRES - 1, SECRET, SID_2)).toEqual({ ok: false, reason: "bad_signature" });
    const other = createSessionToken({ secret: SECRET, sessionId: SID_2, expiresAtMs: EXPIRES });
    expect(check(other, EXPIRES - 1, SECRET, SID)).toEqual({ ok: false, reason: "bad_signature" });
    expect(check(other, EXPIRES - 1, SECRET, SID_2)).toEqual({ ok: true, expiresAtMs: EXPIRES });
  });

  it.each([-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    "verify S2: createSessionToken throws a RangeError for expiresAtMs %s",
    (expiresAtMs) => {
      expect(() => createSessionToken({ secret: SECRET, sessionId: SID, expiresAtMs })).toThrow(RangeError);
    },
  );

  it("verify S2: createSessionToken throws a RangeError for an empty secret and an empty sessionId", () => {
    expect(() => createSessionToken({ secret: "", sessionId: SID, expiresAtMs: EXPIRES })).toThrow(RangeError);
    expect(() => createSessionToken({ secret: SECRET, sessionId: "", expiresAtMs: EXPIRES })).toThrow(RangeError);
  });

  it("verify S2: an empty secret in the check gives bad_signature for a token signed with an empty key", () => {
    const signature = createHmac("sha256", "").update(`v1.${E}.${SID}`, "utf8").digest("base64url");
    expect(check(`v1.${E}.${signature}`, EXPIRES - 1, "")).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("verify S2: each token has a maximum of 512 characters, the token form, and only URL-safe characters", () => {
    const inputs = [
      { secret: SECRET, sessionId: SID, expiresAtMs: 0 },
      { secret: SECRET, sessionId: SID, expiresAtMs: EXPIRES },
      { secret: SECRET, sessionId: SID, expiresAtMs: Number.MAX_SAFE_INTEGER },
      { secret: "s".repeat(300), sessionId: "x".repeat(1000), expiresAtMs: 123 },
      { secret: SECRET_2, sessionId: "a b/c?d&e=f%g", expiresAtMs: 1 },
    ];
    for (const input of inputs) {
      const token = createSessionToken(input);
      expect(token.length).toBeLessThanOrEqual(512);
      expect(token).toMatch(FORM);
      expect(encodeURIComponent(token)).toBe(token);
      expect(checkSessionToken({ ...input, token, nowMs: input.expiresAtMs - 1 })).toEqual({
        ok: true,
        expiresAtMs: input.expiresAtMs,
      });
    }
    expect(createSessionToken({ secret: SECRET, sessionId: SID, expiresAtMs: 0 }).startsWith("v1.0.")).toBe(true);
  });
});
