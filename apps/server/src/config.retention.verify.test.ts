import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import {
  DATA_RETENTION_DAYS_MESSAGE,
  DEFAULT_DATA_RETENTION_DAYS,
  assertDataRetentionDays,
  loadConfig,
} from "./config.js";

// Locked test of the verifier (run 20261228-0202-retain, subtask S1).
// It examines the config value DATA_RETENTION_DAYS through the names of the plan.

/** The message of the error that fn throws, or "" when it does not throw. */
function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return (error as Error).message;
  }
  return "";
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("DATA_RETENTION_DAYS (verifier S1)", () => {
  it("has the default 0 and the exact message text", () => {
    expect(DEFAULT_DATA_RETENTION_DAYS).toBe(0);
    expect(DATA_RETENTION_DAYS_MESSAGE).toBe(
      "DATA_RETENTION_DAYS must be an integer of 0 or more, written with digits only, or no value.",
    );
  });

  it.each([
    { name: "no value", env: {} as Record<string, string>, days: 0 },
    { name: "an empty value", env: { DATA_RETENTION_DAYS: "" }, days: 0 },
    { name: "spaces only", env: { DATA_RETENTION_DAYS: "   " }, days: 0 },
    { name: "tab, space and new line", env: { DATA_RETENTION_DAYS: "\t \n" }, days: 0 },
    { name: "0", env: { DATA_RETENTION_DAYS: "0" }, days: 0 },
    { name: "7", env: { DATA_RETENTION_DAYS: "7" }, days: 7 },
    { name: "spaces around 30", env: { DATA_RETENTION_DAYS: " 30 " }, days: 30 },
    { name: "3650", env: { DATA_RETENTION_DAYS: "3650" }, days: 3650 },
  ])("loadConfig reads $name as $days", ({ env, days }) => {
    expect(loadConfig(env).dataRetentionDays).toBe(days);
  });

  it("keeps the other default values when DATA_RETENTION_DAYS has a value", () => {
    expect(loadConfig({ DATA_RETENTION_DAYS: "7" })).toEqual({
      port: 8787,
      host: "127.0.0.1",
      logLevel: "info",
      sessionConnectTtlMs: 60_000,
      sessionDataTtlMs: 86_400_000,
      dataRetentionDays: 7,
    });
  });

  it.each(["-1", "1.5", "abc", "1e2", "+3", "0x10", "7days", "9007199254740993"])(
    "loadConfig throws an Error with the message for %j",
    (raw) => {
      const message = messageOf(() => loadConfig({ DATA_RETENTION_DAYS: raw }));
      expect(message, raw).toContain(DATA_RETENTION_DAYS_MESSAGE);
    },
  );

  it("assertDataRetentionDays accepts 0, 7 and 3650", () => {
    for (const days of [0, 7, 3650]) {
      expect(() => assertDataRetentionDays(days), String(days)).not.toThrow();
    }
  });

  it("assertDataRetentionDays throws exactly the message for a value that is not an integer of 0 or more", () => {
    for (const days of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 2]) {
      expect(messageOf(() => assertDataRetentionDays(days)), String(days)).toBe(
        DATA_RETENTION_DAYS_MESSAGE,
      );
    }
  });

  it.each(["-1", "1.5", "abc", "7days"])(
    "buildApp rejects when process.env gives DATA_RETENTION_DAYS=%j (a wrong value stops the start)",
    async (raw) => {
      vi.stubEnv("DATA_RETENTION_DAYS", raw);
      await expect(buildApp({ logger: false, webClientDir: null })).rejects.toThrow(
        DATA_RETENTION_DAYS_MESSAGE,
      );
    },
  );
});
