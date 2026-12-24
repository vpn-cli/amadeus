import { describe, expect, it } from "vitest";
import type { UsageSource } from "./types.js";
import { isUsageQuantity, UnitUsage } from "./unit-usage.js";

// Locked verifier test (run 20261224-1535-usage, subtask S5). Do not edit.

describe("UnitUsage", () => {
  it("adds pipeline counts until the first report, then the last report is the value", () => {
    const unit = new UnitUsage();
    expect(unit.value).toBe(0);
    expect(unit.source).toBe("pipeline");

    expect(unit.addPipelineCount(1100)).toBe(1100);
    expect(unit.value).toBe(1100);
    expect(unit.source).toBe("pipeline");

    expect(unit.addReport(300)).toBe(-800);
    expect(unit.value).toBe(300);
    const source: UsageSource = unit.source;
    expect(source).toBe("adapter");

    expect(unit.addPipelineCount(20)).toBe(0);
    expect(unit.value).toBe(300);

    expect(unit.addReport(700)).toBe(400);
    expect(unit.addReport(10_000)).toBe(9300);
    expect(unit.addReport(10_000)).toBe(0);
    expect(unit.value).toBe(10_000);
    expect(unit.source).toBe("adapter");
  });

  it("a first report of 0 sets the source adapter, and later pipeline counts add nothing", () => {
    const unit = new UnitUsage();
    expect(unit.addReport(0)).toBe(0);
    expect(unit.value).toBe(0);
    expect(unit.source).toBe("adapter");
    expect(unit.addPipelineCount(640)).toBe(0);
    expect(unit.value).toBe(0);
  });

  it("each unit is separate", () => {
    const a = new UnitUsage();
    const b = new UnitUsage();
    a.addReport(30);
    expect(b.addPipelineCount(31)).toBe(31);
    expect(b.source).toBe("pipeline");
    expect(a.value + b.value).toBe(61);
  });
});

describe("isUsageQuantity", () => {
  it("is true only for a finite number of 0 or more", () => {
    expect(isUsageQuantity(0)).toBe(true);
    expect(isUsageQuantity(12.5)).toBe(true);
    expect(isUsageQuantity(10_000)).toBe(true);
    expect(isUsageQuantity(Number.NaN)).toBe(false);
    expect(isUsageQuantity(-1)).toBe(false);
    expect(isUsageQuantity(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isUsageQuantity(Number.NEGATIVE_INFINITY)).toBe(false);
    expect(isUsageQuantity("5")).toBe(false);
    expect(isUsageQuantity(undefined)).toBe(false);
    expect(isUsageQuantity(null)).toBe(false);
  });
});
