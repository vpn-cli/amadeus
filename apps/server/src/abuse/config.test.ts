import { describe, expect, it } from "vitest";
import { ABUSE_CONFIG_OFF, loadAbuseConfig } from "./config.js";

const LIMIT_VARIABLES = [
  "RATE_LIMIT_PER_MINUTE",
  "MAX_CONCURRENT_SESSIONS",
  "DAILY_CALL_LIMIT",
] as const;

describe("loadAbuseConfig", () => {
  it("each limit is off when its variable has no value", () => {
    expect(ABUSE_CONFIG_OFF).toEqual({
      allowedOrigins: null,
      rateLimitPerMinute: null,
      maxConcurrentSessions: null,
      dailyCallLimit: null,
      trustedProxyHops: 0,
    });
    expect(loadAbuseConfig({})).toEqual(ABUSE_CONFIG_OFF);
    expect(
      loadAbuseConfig({
        ALLOWED_ORIGINS: "",
        RATE_LIMIT_PER_MINUTE: "  ",
        MAX_CONCURRENT_SESSIONS: "",
        DAILY_CALL_LIMIT: "\t",
        TRUSTED_PROXY_HOPS: " ",
      }),
    ).toEqual(ABUSE_CONFIG_OFF);
  });

  it("ignores variables that are not abuse variables", () => {
    expect(loadAbuseConfig({ PORT: "8787", HOST: "0.0.0.0" })).toEqual(
      ABUSE_CONFIG_OFF,
    );
  });

  it("normalizes ALLOWED_ORIGINS and keeps the sequence", () => {
    expect(
      loadAbuseConfig({
        ALLOWED_ORIGINS: "https://Demo.Example.com/, http://localhost:5173",
      }).allowedOrigins,
    ).toEqual(["https://demo.example.com", "http://localhost:5173"]);
  });

  it("ignores an empty origin entry and removes a duplicate origin", () => {
    expect(
      loadAbuseConfig({ ALLOWED_ORIGINS: "https://a.example, https://a.example/," })
        .allowedOrigins,
    ).toEqual(["https://a.example"]);
    expect(
      loadAbuseConfig({
        ALLOWED_ORIGINS: "http://b.example, ,https://a.example,HTTP://B.example:80",
      }).allowedOrigins,
    ).toEqual(["http://b.example", "https://a.example"]);
  });

  it.each([
    "demo.example.com",
    "*",
    ",",
    " , , ",
    "https://a.example/path",
    "ftp://a.example",
    "https://a.example, null",
  ])("throws for ALLOWED_ORIGINS=%j", (value) => {
    expect(() => loadAbuseConfig({ ALLOWED_ORIGINS: value })).toThrow(Error);
  });

  it("reads each numeric limit and TRUSTED_PROXY_HOPS", () => {
    expect(loadAbuseConfig({ RATE_LIMIT_PER_MINUTE: "30" }).rateLimitPerMinute).toBe(30);
    expect(loadAbuseConfig({ MAX_CONCURRENT_SESSIONS: "4" }).maxConcurrentSessions).toBe(4);
    expect(loadAbuseConfig({ DAILY_CALL_LIMIT: "200" }).dailyCallLimit).toBe(200);
    expect(loadAbuseConfig({ TRUSTED_PROXY_HOPS: "1" }).trustedProxyHops).toBe(1);
    expect(loadAbuseConfig({ TRUSTED_PROXY_HOPS: "0" }).trustedProxyHops).toBe(0);
  });

  it("trims spaces around a numeric value", () => {
    expect(loadAbuseConfig({ RATE_LIMIT_PER_MINUTE: " 1 " }).rateLimitPerMinute).toBe(1);
  });

  it("changes only the field of the variable that has a value", () => {
    expect(loadAbuseConfig({ DAILY_CALL_LIMIT: "200" })).toEqual({
      ...ABUSE_CONFIG_OFF,
      dailyCallLimit: 200,
    });
  });

  it("reads all 5 variables together", () => {
    expect(
      loadAbuseConfig({
        ALLOWED_ORIGINS: "https://demo.example.com",
        RATE_LIMIT_PER_MINUTE: "30",
        MAX_CONCURRENT_SESSIONS: "4",
        DAILY_CALL_LIMIT: "200",
        TRUSTED_PROXY_HOPS: "1",
      }),
    ).toEqual({
      allowedOrigins: ["https://demo.example.com"],
      rateLimitPerMinute: 30,
      maxConcurrentSessions: 4,
      dailyCallLimit: 200,
      trustedProxyHops: 1,
    });
  });

  it.each(
    LIMIT_VARIABLES.flatMap((name) =>
      ["0", "-1", "1.5", "abc", "1e2", "0x10", "99999999999999999999"].map(
        (value) => [name, value] as const,
      ),
    ),
  )("throws for %s=%j", (name, value) => {
    expect(() => loadAbuseConfig({ [name]: value })).toThrow(Error);
  });

  it.each(["-1", "1.5", "abc", "1e2"])("throws for TRUSTED_PROXY_HOPS=%j", (value) => {
    expect(() => loadAbuseConfig({ TRUSTED_PROXY_HOPS: value })).toThrow(Error);
  });
});
