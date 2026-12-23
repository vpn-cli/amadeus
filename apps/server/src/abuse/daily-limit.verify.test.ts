import { describe, expect, it } from "vitest";
import { MS_PER_DAY, msUntilNextUtcDay, utcDayKey } from "./daily-limit.js";

describe("verify S5: UTC day helpers", () => {
  it("MS_PER_DAY is 86400000", () => {
    expect(MS_PER_DAY).toBe(86_400_000);
  });

  it.each([
    [0, "1970-01-01"],
    [Date.UTC(2026, 0, 15, 0, 0, 0, 0), "2026-01-15"],
    [Date.UTC(2026, 0, 15, 23, 59, 59, 999), "2026-01-15"],
    [Date.UTC(2026, 0, 16, 0, 0, 0, 0), "2026-01-16"],
    [Date.UTC(2026, 11, 31, 23, 59, 59, 999), "2026-12-31"],
  ])("utcDayKey(%d) returns %j", (epochMs, expected) => {
    expect(utcDayKey(epochMs)).toBe(expected);
  });

  it.each([
    [Date.UTC(2026, 0, 15, 23, 59, 0, 0), 60_000],
    [Date.UTC(2026, 0, 15, 23, 59, 59, 999), 1],
    [Date.UTC(2026, 0, 15, 0, 0, 0, 0), 86_400_000],
  ])("msUntilNextUtcDay(%d) returns %d", (epochMs, expected) => {
    expect(msUntilNextUtcDay(epochMs)).toBe(expected);
  });
});
