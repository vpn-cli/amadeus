import { describe, expect, it } from "vitest";
import { MS_PER_DAY, msUntilNextUtcDay, utcDayKey } from "./daily-limit.js";

describe("daily limit: UTC day rules", () => {
  it("MS_PER_DAY is the length of one day in ms", () => {
    expect(MS_PER_DAY).toBe(24 * 60 * 60 * 1000);
  });

  it.each([
    [0, "1970-01-01"],
    [Date.UTC(2026, 0, 15, 0, 0, 0, 0), "2026-01-15"],
    [Date.UTC(2026, 0, 15, 23, 59, 59, 999), "2026-01-15"],
    [Date.UTC(2026, 0, 16, 0, 0, 0, 0), "2026-01-16"],
    [Date.UTC(2026, 11, 31, 23, 59, 59, 999), "2026-12-31"],
    [Date.UTC(2027, 0, 1, 0, 0, 0, 0), "2027-01-01"],
    [Date.UTC(2028, 1, 29, 12, 0, 0, 0), "2028-02-29"],
  ])("utcDayKey(%d) is %j", (epochMs, expected) => {
    expect(utcDayKey(epochMs)).toBe(expected);
  });

  it.each([
    [Date.UTC(2026, 0, 15, 23, 59, 0, 0), 60_000],
    [Date.UTC(2026, 0, 15, 23, 59, 59, 999), 1],
    [Date.UTC(2026, 0, 15, 0, 0, 0, 0), 86_400_000],
    [Date.UTC(2026, 0, 15, 12, 0, 0, 0), 43_200_000],
    [0, 86_400_000],
  ])("msUntilNextUtcDay(%d) is %d", (epochMs, expected) => {
    expect(msUntilNextUtcDay(epochMs)).toBe(expected);
  });

  it("the time to the next day ends at a new day key, and 1 ms before it is the same day", () => {
    const start = Date.UTC(2026, 5, 30, 17, 23, 45, 678);
    const delta = msUntilNextUtcDay(start);
    expect(delta).toBeGreaterThanOrEqual(1);
    expect(delta).toBeLessThanOrEqual(MS_PER_DAY);
    expect(utcDayKey(start + delta - 1)).toBe("2026-06-30");
    expect(utcDayKey(start + delta)).toBe("2026-07-01");
    expect(msUntilNextUtcDay(start + delta)).toBe(MS_PER_DAY);
  });
});
