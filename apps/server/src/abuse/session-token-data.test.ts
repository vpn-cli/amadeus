import { describe, expect, it } from "vitest";
import { checkSessionDataToken, checkSessionToken, createSessionToken } from "./session-token.js";

const SECRET = "0123456789abcdef0123456789abcdef";
const OTHER_SECRET = "fedcba9876543210fedcba9876543210";
const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_SESSION_ID = "22222222-2222-4222-8222-222222222222";
/** The time that POST /sessions made the token. */
const START_MS = 1_700_000_000_000;
const CONNECT_TTL_MS = 60_000;
const DATA_TTL_MS = 86_400_000;
/** token_expires_at = the start time plus the connect life. */
const EXPIRES_AT_MS = START_MS + CONNECT_TTL_MS;
const TOKEN = createSessionToken({ secret: SECRET, sessionId: SESSION_ID, expiresAtMs: EXPIRES_AT_MS });

function dataCheckAt(
  token: string | undefined,
  nowMs: number,
  options: { secret?: string; sessionId?: string; connectTtlMs?: number; dataTtlMs?: number } = {},
) {
  return checkSessionDataToken({
    secret: options.secret ?? SECRET,
    sessionId: options.sessionId ?? SESSION_ID,
    token,
    nowMs,
    connectTtlMs: options.connectTtlMs ?? CONNECT_TTL_MS,
    dataTtlMs: options.dataTtlMs ?? DATA_TTL_MS,
  });
}

describe("checkSessionDataToken", () => {
  it("accepts the token after token_expires_at: the connect life does not stop a read", () => {
    const ok = { ok: true, expiresAtMs: EXPIRES_AT_MS };
    expect(dataCheckAt(TOKEN, START_MS)).toEqual(ok);
    expect(dataCheckAt(TOKEN, EXPIRES_AT_MS)).toEqual(ok);
    expect(dataCheckAt(TOKEN, EXPIRES_AT_MS + 1)).toEqual(ok);
    // The connect check refuses the same token at the same times.
    expect(
      checkSessionToken({ secret: SECRET, sessionId: SESSION_ID, token: TOKEN, nowMs: EXPIRES_AT_MS + 1 }),
    ).toEqual({ ok: false, reason: "expired" });
  });

  it("accepts the token while now <= token_expires_at - connectTtlMs + dataTtlMs, and refuses it 1 ms later", () => {
    const limit = EXPIRES_AT_MS - CONNECT_TTL_MS + DATA_TTL_MS;
    expect(limit).toBe(START_MS + DATA_TTL_MS);
    expect(dataCheckAt(TOKEN, limit - 1)).toEqual({ ok: true, expiresAtMs: EXPIRES_AT_MS });
    expect(dataCheckAt(TOKEN, limit)).toEqual({ ok: true, expiresAtMs: EXPIRES_AT_MS });
    expect(dataCheckAt(TOKEN, limit + 1)).toEqual({ ok: false, reason: "expired" });
    expect(dataCheckAt(TOKEN, limit + 86_400_000)).toEqual({ ok: false, reason: "expired" });
  });

  it("uses the given data life", () => {
    const limit = START_MS + 120_000;
    expect(dataCheckAt(TOKEN, limit, { dataTtlMs: 120_000 })).toEqual({ ok: true, expiresAtMs: EXPIRES_AT_MS });
    expect(dataCheckAt(TOKEN, limit + 1, { dataTtlMs: 120_000 })).toEqual({ ok: false, reason: "expired" });
  });

  it("with a data life equal to the connect life, accepts the token until token_expires_at, included", () => {
    const options = { dataTtlMs: CONNECT_TTL_MS };
    expect(dataCheckAt(TOKEN, EXPIRES_AT_MS, options)).toEqual({ ok: true, expiresAtMs: EXPIRES_AT_MS });
    expect(dataCheckAt(TOKEN, EXPIRES_AT_MS + 1, options)).toEqual({ ok: false, reason: "expired" });
  });

  it("moves the computed start time when the connect life changes after the token was made", () => {
    // The token was made with a connect life of 60 000 ms. The server now has 30 000 ms.
    // The computed start time is token_expires_at - 30 000 = START_MS + 30 000, so the read
    // life ends 30 000 ms later than with the life of the token.
    const later = { connectTtlMs: 30_000, dataTtlMs: 120_000 };
    const limit = EXPIRES_AT_MS - 30_000 + 120_000;
    expect(limit).toBe(START_MS + 150_000);
    expect(dataCheckAt(TOKEN, limit, later)).toEqual({ ok: true, expiresAtMs: EXPIRES_AT_MS });
    expect(dataCheckAt(TOKEN, limit + 1, later)).toEqual({ ok: false, reason: "expired" });
    // A longer connect life moves the computed start time back, so the read life ends earlier.
    const longer = { connectTtlMs: 90_000, dataTtlMs: 120_000 };
    expect(dataCheckAt(TOKEN, START_MS + 90_000, longer)).toEqual({ ok: true, expiresAtMs: EXPIRES_AT_MS });
    expect(dataCheckAt(TOKEN, START_MS + 90_001, longer)).toEqual({ ok: false, reason: "expired" });
  });

  it("gives the same failures as checkSessionToken before the life check", () => {
    const changed = `${TOKEN.slice(0, -1)}${TOKEN.endsWith("x") ? "y" : "x"}`;
    const ourOld = createSessionToken({ secret: OTHER_SECRET, sessionId: SESSION_ID, expiresAtMs: EXPIRES_AT_MS });
    const otherSession = createSessionToken({
      secret: SECRET,
      sessionId: OTHER_SESSION_ID,
      expiresAtMs: EXPIRES_AT_MS,
    });
    const cases: ReadonlyArray<readonly [string | undefined, string]> = [
      [undefined, "absent"],
      ["", "malformed"],
      ["abc", "malformed"],
      ["t".repeat(513), "malformed"],
      [`v1.01700000060000.${TOKEN.split(".")[2] ?? ""}`, "malformed"],
      [changed, "bad_signature"],
      [ourOld, "bad_signature"],
      [otherSession, "bad_signature"],
      [`v1.${EXPIRES_AT_MS + 1}.${TOKEN.split(".")[2] ?? ""}`, "bad_signature"],
    ];
    for (const [token, reason] of cases) {
      expect(dataCheckAt(token, START_MS), String(token)).toEqual({ ok: false, reason });
      expect(
        checkSessionToken({ secret: SECRET, sessionId: SESSION_ID, token, nowMs: START_MS }),
        String(token),
      ).toEqual({ ok: false, reason });
    }
    expect(dataCheckAt(TOKEN, START_MS, { secret: "" })).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("does the signature check before the life check", () => {
    const changed = `${TOKEN.slice(0, -1)}${TOKEN.endsWith("x") ? "y" : "x"}`;
    expect(dataCheckAt(changed, START_MS + DATA_TTL_MS + 1)).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("refuses the token when a time or a life is not a finite number", () => {
    for (const nowMs of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(dataCheckAt(TOKEN, nowMs), String(nowMs)).toEqual({ ok: false, reason: "expired" });
    }
    for (const life of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(dataCheckAt(TOKEN, START_MS, { connectTtlMs: life }), `connect ${life}`).toEqual({
        ok: false,
        reason: "expired",
      });
      expect(dataCheckAt(TOKEN, START_MS, { dataTtlMs: life }), `data ${life}`).toEqual({
        ok: false,
        reason: "expired",
      });
    }
  });

  it("does not throw", () => {
    for (const token of [undefined, "", "v1.x.y", TOKEN]) {
      expect(() => dataCheckAt(token, Number.NaN, { secret: "", connectTtlMs: Number.NaN })).not.toThrow();
    }
  });
});
