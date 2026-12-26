// @vitest-environment node
import { describe, expect, it } from "vitest";
import { formatClock, formatIsoTime, formatJson } from "./format.js";

describe("formatClock", () => {
  it.each([
    [0, "0:00.0"],
    [99, "0:00.0"],
    [100, "0:00.1"],
    [2600, "0:02.6"],
    [8940, "0:08.9"],
    [10000, "0:10.0"],
    [11900, "0:11.9"],
    [15400, "0:15.4"],
    [59999, "0:59.9"],
    [60000, "1:00.0"],
    [61240, "1:01.2"],
    [65000, "1:05.0"],
    [65432, "1:05.4"],
    [599999, "9:59.9"],
    [600000, "10:00.0"],
    [3600000, "60:00.0"],
    [-5, "0:00.0"],
    [Number.NaN, "0:00.0"],
    [Number.POSITIVE_INFINITY, "0:00.0"],
  ] as const)("formats %d ms as %s", (ms, expected) => {
    expect(formatClock(ms)).toBe(expected);
  });
});

describe("formatJson", () => {
  it("gives 3 lines with 2 spaces of indent for one key", () => {
    expect(formatJson({ order_id: "1042" })).toBe('{\n  "order_id": "1042"\n}');
  });

  it.each([
    [null, "null"],
    ["text", '"text"'],
    [12, "12"],
    [[], "[]"],
  ] as const)("formats %j", (value, expected) => {
    expect(formatJson(value)).toBe(expected);
  });

  it("gives 'none' for undefined", () => {
    expect(formatJson(undefined)).toBe("none");
  });

  it("gives 'none' when JSON.stringify throws or gives undefined", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(formatJson(cyclic)).toBe("none");
    expect(formatJson(() => 1)).toBe("none");
    expect(formatJson(BigInt(1))).toBe("none");
  });
});

describe("formatIsoTime", () => {
  it("gives the ISO text of the time", () => {
    expect(formatIsoTime(1767225600000)).toBe("2026-01-01T00:00:00.000Z");
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 8.64e15 + 1])(
    "gives 'unknown' for %d",
    (value) => {
      expect(formatIsoTime(value)).toBe("unknown");
    },
  );
});
