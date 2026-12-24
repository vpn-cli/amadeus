import { describe, expect, it } from "vitest";
import { isUsageQuantity, UnitUsage } from "./unit-usage.js";

describe("UnitUsage", () => {
  it("starts at 0 with the source pipeline", () => {
    const unit = new UnitUsage();
    expect(unit.value).toBe(0);
    expect(unit.source).toBe("pipeline");
  });

  it("gives the deltas of pipeline counts and 3 reports in one unit", () => {
    const unit = new UnitUsage();

    expect(unit.addPipelineCount(1100)).toBe(1100);
    expect(unit.value).toBe(1100);
    expect(unit.source).toBe("pipeline");

    // The first report replaces the pipeline count: 300 - 1100 = -800.
    expect(unit.addReport(300)).toBe(-800);
    expect(unit.value).toBe(300);
    expect(unit.source).toBe("adapter");

    // After the first report, a pipeline count adds nothing.
    expect(unit.addPipelineCount(20)).toBe(0);
    expect(unit.value).toBe(300);
    expect(unit.source).toBe("adapter");

    // Each later report replaces the value: the deltas add up to the last report.
    expect(unit.addReport(700)).toBe(400);
    expect(unit.value).toBe(700);
    expect(unit.addReport(10_000)).toBe(9300);
    expect(unit.value).toBe(10_000);
    expect(unit.addReport(10_000)).toBe(0);
    expect(unit.value).toBe(10_000);
    expect(unit.source).toBe("adapter");

    // The sum of all deltas is the value.
    expect(1100 - 800 + 0 + 400 + 9300 + 0).toBe(unit.value);
  });

  it("a report that is smaller than the pipeline count gives a negative delta", () => {
    const unit = new UnitUsage();
    expect(unit.addPipelineCount(57)).toBe(57);
    expect(unit.addReport(30)).toBe(-27);
    expect(unit.value).toBe(30);
  });

  it("a first report of 0 sets the source adapter", () => {
    const unit = new UnitUsage();
    expect(unit.addReport(0)).toBe(0);
    expect(unit.value).toBe(0);
    expect(unit.source).toBe("adapter");
    expect(unit.addPipelineCount(640)).toBe(0);
    expect(unit.value).toBe(0);
  });
});

describe("isUsageQuantity", () => {
  it("is true for a finite number of 0 or more", () => {
    expect(isUsageQuantity(0)).toBe(true);
    expect(isUsageQuantity(12.5)).toBe(true);
    expect(isUsageQuantity(10_000)).toBe(true);
  });

  it("is false for NaN, a negative number, Infinity, a string and undefined", () => {
    expect(isUsageQuantity(Number.NaN)).toBe(false);
    expect(isUsageQuantity(-1)).toBe(false);
    expect(isUsageQuantity(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isUsageQuantity(Number.NEGATIVE_INFINITY)).toBe(false);
    expect(isUsageQuantity("5")).toBe(false);
    expect(isUsageQuantity(undefined)).toBe(false);
    expect(isUsageQuantity(null)).toBe(false);
  });
});
