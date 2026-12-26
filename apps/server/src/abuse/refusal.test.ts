import { describe, expect, it } from "vitest";
import { REFUSALS, refusalBody } from "./refusal.js";

describe("REFUSALS", () => {
  it("has the fixed 401 refusal invalid_session_token", () => {
    expect(REFUSALS.invalid_session_token).toEqual({
      status: 401,
      error: "invalid_session_token",
      message: "The session token is absent or not valid.",
    });
    expect(Object.isFrozen(REFUSALS.invalid_session_token)).toBe(true);
    expect(Object.isFrozen(REFUSALS)).toBe(true);
  });

  it("gives a body with exactly the keys error and message", () => {
    expect(refusalBody(REFUSALS.invalid_session_token)).toStrictEqual({
      error: "invalid_session_token",
      message: "The session token is absent or not valid.",
    });
  });

  it("keeps the 4 refusals of the abuse guard", () => {
    expect(REFUSALS.origin_not_allowed).toEqual({
      status: 403,
      error: "origin_not_allowed",
      message: "This origin is not allowed.",
    });
    expect(REFUSALS.rate_limited).toEqual({
      status: 429,
      error: "rate_limited",
      message: "Too many requests from this address. Try again later.",
    });
    expect(REFUSALS.too_many_sessions).toEqual({
      status: 503,
      error: "too_many_sessions",
      message: "All call slots are in use. Try again later.",
    });
    expect(REFUSALS.daily_limit_reached).toEqual({
      status: 503,
      error: "daily_limit_reached",
      message: "The daily call limit is reached. Try again after 00:00 UTC.",
    });
    expect(Object.keys(REFUSALS)).toHaveLength(5);
  });
});
