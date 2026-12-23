import { describe, expect, it } from "vitest";
import { ABUSE_CONFIG_OFF, loadAbuseConfig } from "./config.js";

describe("verify S2: loadAbuseConfig", () => {
  it("ABUSE_CONFIG_OFF has each limit off", () => {
    expect(ABUSE_CONFIG_OFF).toEqual({
      allowedOrigins: null,
      rateLimitPerMinute: null,
      maxConcurrentSessions: null,
      dailyCallLimit: null,
      trustedProxyHops: 0,
    });
  });

  it("an empty environment gives ABUSE_CONFIG_OFF", () => {
    expect(loadAbuseConfig({})).toEqual(ABUSE_CONFIG_OFF);
  });

  it("empty values and values with only spaces give ABUSE_CONFIG_OFF", () => {
    expect(
      loadAbuseConfig({
        ALLOWED_ORIGINS: "",
        RATE_LIMIT_PER_MINUTE: "  ",
        MAX_CONCURRENT_SESSIONS: "",
        DAILY_CALL_LIMIT: "",
        TRUSTED_PROXY_HOPS: "",
      }),
    ).toEqual(ABUSE_CONFIG_OFF);
  });

  it("ALLOWED_ORIGINS gives normalized origins in sequence", () => {
    expect(
      loadAbuseConfig({
        ALLOWED_ORIGINS: "https://Demo.Example.com/, http://localhost:5173",
      }).allowedOrigins,
    ).toEqual(["https://demo.example.com", "http://localhost:5173"]);
  });

  it("ALLOWED_ORIGINS ignores an empty entry and removes a duplicate", () => {
    expect(
      loadAbuseConfig({ ALLOWED_ORIGINS: "https://a.example, https://a.example/," })
        .allowedOrigins,
    ).toEqual(["https://a.example"]);
  });

  it.each(["demo.example.com", "*", ","])(
    "ALLOWED_ORIGINS=%j throws",
    (value) => {
      expect(() => loadAbuseConfig({ ALLOWED_ORIGINS: value })).toThrow();
    },
  );

  it("reads the 3 numeric limits and TRUSTED_PROXY_HOPS", () => {
    expect(loadAbuseConfig({ RATE_LIMIT_PER_MINUTE: "30" }).rateLimitPerMinute).toBe(30);
    expect(loadAbuseConfig({ MAX_CONCURRENT_SESSIONS: "4" }).maxConcurrentSessions).toBe(4);
    expect(loadAbuseConfig({ DAILY_CALL_LIMIT: "200" }).dailyCallLimit).toBe(200);
    expect(loadAbuseConfig({ TRUSTED_PROXY_HOPS: "1" }).trustedProxyHops).toBe(1);
    expect(loadAbuseConfig({ TRUSTED_PROXY_HOPS: "0" }).trustedProxyHops).toBe(0);
  });

  const limitNames = [
    "RATE_LIMIT_PER_MINUTE",
    "MAX_CONCURRENT_SESSIONS",
    "DAILY_CALL_LIMIT",
  ] as const;
  const limitCases = limitNames.flatMap((name) =>
    ["0", "-1", "1.5", "abc"].map((value) => [name, value] as const),
  );

  it.each(limitCases)("%s=%j throws", (name, value) => {
    expect(() => loadAbuseConfig({ [name]: value })).toThrow();
  });

  it.each(["-1", "1.5", "abc"])("TRUSTED_PROXY_HOPS=%j throws", (value) => {
    expect(() => loadAbuseConfig({ TRUSTED_PROXY_HOPS: value })).toThrow();
  });
});
