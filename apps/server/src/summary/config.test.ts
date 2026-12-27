import { describe, expect, it } from "vitest";
import {
  DEFAULT_SUMMARY_PROVIDER,
  loadSummaryConfig,
  SUMMARY_CONFIG_OFF,
  SUMMARY_PROVIDERS,
} from "./config.js";

describe("loadSummaryConfig", () => {
  it("is off by default, with the default model and timeout", () => {
    expect(loadSummaryConfig({})).toEqual({
      enabled: false,
      model: "openai/gpt-oss-20b",
      timeoutMs: 15000,
      provider: "groq",
    });
    expect(loadSummaryConfig({})).toEqual(SUMMARY_CONFIG_OFF);
  });

  it("an empty or blank value counts as not set", () => {
    expect(
      loadSummaryConfig({ CALL_SUMMARY: "\t", CALL_SUMMARY_MODEL: "", CALL_SUMMARY_TIMEOUT_MS: "  " }),
    ).toEqual(SUMMARY_CONFIG_OFF);
  });

  it("CALL_SUMMARY on and off, with a trim", () => {
    expect(loadSummaryConfig({ CALL_SUMMARY: "on" }).enabled).toBe(true);
    expect(loadSummaryConfig({ CALL_SUMMARY: " on " }).enabled).toBe(true);
    expect(loadSummaryConfig({ CALL_SUMMARY: "off" }).enabled).toBe(false);
    expect(loadSummaryConfig({ CALL_SUMMARY: "" }).enabled).toBe(false);
    expect(loadSummaryConfig({ CALL_SUMMARY: "   " }).enabled).toBe(false);
  });

  it.each(["true", "ON", "1", "yes", "Off"])("CALL_SUMMARY %j throws (case-sensitive)", (value) => {
    expect(() => loadSummaryConfig({ CALL_SUMMARY: value })).toThrow(/CALL_SUMMARY/);
  });

  it("CALL_SUMMARY_MODEL is trimmed, also when the summary is off", () => {
    expect(loadSummaryConfig({ CALL_SUMMARY_MODEL: " my/model " }).model).toBe("my/model");
    expect(loadSummaryConfig({ CALL_SUMMARY: "off", CALL_SUMMARY_MODEL: "x" }).model).toBe("x");
  });

  it("CALL_SUMMARY_TIMEOUT_MS accepts the limits 1000 and 120000", () => {
    expect(loadSummaryConfig({ CALL_SUMMARY_TIMEOUT_MS: "1000" }).timeoutMs).toBe(1000);
    expect(loadSummaryConfig({ CALL_SUMMARY_TIMEOUT_MS: "120000" }).timeoutMs).toBe(120000);
    expect(loadSummaryConfig({ CALL_SUMMARY_TIMEOUT_MS: " 5000 " }).timeoutMs).toBe(5000);
  });

  it.each(["999", "120001", "1.5", "abc", "-5", "1e4", "0"])(
    "CALL_SUMMARY_TIMEOUT_MS %j throws, also when the summary is off",
    (value) => {
      expect(() => loadSummaryConfig({ CALL_SUMMARY_TIMEOUT_MS: value })).toThrow(
        /CALL_SUMMARY_TIMEOUT_MS/,
      );
      expect(() =>
        loadSummaryConfig({ CALL_SUMMARY: "off", CALL_SUMMARY_TIMEOUT_MS: value }),
      ).toThrow(/CALL_SUMMARY_TIMEOUT_MS/);
    },
  );

  it("CALL_SUMMARY_PROVIDER is groq by default, and accepts groq and local with a trim", () => {
    expect(DEFAULT_SUMMARY_PROVIDER).toBe("groq");
    expect(SUMMARY_PROVIDERS).toEqual(["groq", "local"]);
    for (const value of [undefined, "", "   "]) {
      expect(loadSummaryConfig({ CALL_SUMMARY_PROVIDER: value }).provider).toBe("groq");
    }
    expect(loadSummaryConfig({ CALL_SUMMARY_PROVIDER: "groq" }).provider).toBe("groq");
    expect(loadSummaryConfig({ CALL_SUMMARY_PROVIDER: "local" }).provider).toBe("local");
    expect(loadSummaryConfig({ CALL_SUMMARY_PROVIDER: " local " }).provider).toBe("local");
    expect(
      loadSummaryConfig({
        CALL_SUMMARY: "on",
        CALL_SUMMARY_MODEL: "qwen3-4b-instruct-2507",
        CALL_SUMMARY_PROVIDER: "local",
      }),
    ).toEqual({ enabled: true, model: "qwen3-4b-instruct-2507", timeoutMs: 15000, provider: "local" });
  });

  it.each(["Local", "GROQ", "openai", "fake", "local,groq"])(
    "CALL_SUMMARY_PROVIDER %j throws an Error that names the variable, also when the summary is off",
    (value) => {
      expect(() => loadSummaryConfig({ CALL_SUMMARY_PROVIDER: value })).toThrow(/CALL_SUMMARY_PROVIDER/);
      expect(() =>
        loadSummaryConfig({ CALL_SUMMARY: "off", CALL_SUMMARY_PROVIDER: value }),
      ).toThrow(/CALL_SUMMARY_PROVIDER/);
    },
  );

  it("SUMMARY_CONFIG_OFF is frozen", () => {
    expect(Object.isFrozen(SUMMARY_CONFIG_OFF)).toBe(true);
  });
});
