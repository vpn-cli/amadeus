import { describe, expect, it } from "vitest";
import {
  DEFAULT_SUMMARY_MODEL,
  DEFAULT_SUMMARY_TIMEOUT_MS,
  loadSummaryConfig,
  MAX_SUMMARY_TIMEOUT_MS,
  MIN_SUMMARY_TIMEOUT_MS,
  SUMMARY_CONFIG_OFF,
} from "./config.js";

describe("verify S1: loadSummaryConfig", () => {
  it("the constants have the plan values", () => {
    expect(DEFAULT_SUMMARY_MODEL).toBe("openai/gpt-oss-20b");
    expect(DEFAULT_SUMMARY_TIMEOUT_MS).toBe(15_000);
    expect(MIN_SUMMARY_TIMEOUT_MS).toBe(1_000);
    expect(MAX_SUMMARY_TIMEOUT_MS).toBe(120_000);
  });

  it("an empty environment gives the default config, equal to SUMMARY_CONFIG_OFF", () => {
    const expected = { enabled: false, model: "openai/gpt-oss-20b", timeoutMs: 15000, provider: "groq" };
    expect(loadSummaryConfig({})).toEqual(expected);
    expect(SUMMARY_CONFIG_OFF).toEqual(expected);
  });

  it("the 3 variables with empty text give SUMMARY_CONFIG_OFF (a copy of .env.example)", () => {
    expect(
      loadSummaryConfig({ CALL_SUMMARY: "", CALL_SUMMARY_MODEL: "", CALL_SUMMARY_TIMEOUT_MS: "" }),
    ).toEqual(SUMMARY_CONFIG_OFF);
    expect(
      loadSummaryConfig({ CALL_SUMMARY: "   ", CALL_SUMMARY_MODEL: "  ", CALL_SUMMARY_TIMEOUT_MS: " " }),
    ).toEqual(SUMMARY_CONFIG_OFF);
  });

  it.each(["on", " on "])("CALL_SUMMARY=%j gives enabled true", (value) => {
    expect(loadSummaryConfig({ CALL_SUMMARY: value }).enabled).toBe(true);
  });

  it.each(["off", "", "   "])("CALL_SUMMARY=%j gives enabled false", (value) => {
    expect(loadSummaryConfig({ CALL_SUMMARY: value }).enabled).toBe(false);
  });

  it.each(["true", "ON", "1"])("CALL_SUMMARY=%j throws an Error that names CALL_SUMMARY", (value) => {
    expect(() => loadSummaryConfig({ CALL_SUMMARY: value })).toThrow(Error);
    expect(() => loadSummaryConfig({ CALL_SUMMARY: value })).toThrow(/CALL_SUMMARY/);
  });

  it("CALL_SUMMARY_MODEL is trimmed", () => {
    expect(loadSummaryConfig({ CALL_SUMMARY_MODEL: " my/model " }).model).toBe("my/model");
  });

  it.each([
    ["1000", 1000],
    ["120000", 120000],
    ["2000", 2000],
    ["8000", 8000],
  ])("CALL_SUMMARY_TIMEOUT_MS=%j gives %d", (value, expected) => {
    expect(loadSummaryConfig({ CALL_SUMMARY_TIMEOUT_MS: value }).timeoutMs).toBe(expected);
    expect(
      loadSummaryConfig({ CALL_SUMMARY: "on", CALL_SUMMARY_TIMEOUT_MS: value }).timeoutMs,
    ).toBe(expected);
  });

  it.each(["999", "120001", "1.5", "abc", "-5"])(
    "CALL_SUMMARY_TIMEOUT_MS=%j throws an Error that names CALL_SUMMARY_TIMEOUT_MS",
    (value) => {
      expect(() => loadSummaryConfig({ CALL_SUMMARY_TIMEOUT_MS: value })).toThrow(
        /CALL_SUMMARY_TIMEOUT_MS/,
      );
      expect(() =>
        loadSummaryConfig({ CALL_SUMMARY: "off", CALL_SUMMARY_TIMEOUT_MS: value }),
      ).toThrow(/CALL_SUMMARY_TIMEOUT_MS/);
      expect(() =>
        loadSummaryConfig({ CALL_SUMMARY: "on", CALL_SUMMARY_TIMEOUT_MS: value }),
      ).toThrow(/CALL_SUMMARY_TIMEOUT_MS/);
    },
  );

  it("on, model and timeout together", () => {
    expect(
      loadSummaryConfig({
        CALL_SUMMARY: "on",
        CALL_SUMMARY_MODEL: "fake-summary",
        CALL_SUMMARY_TIMEOUT_MS: "8000",
      }),
    ).toEqual({ enabled: true, model: "fake-summary", timeoutMs: 8000, provider: "groq" });
  });
});
