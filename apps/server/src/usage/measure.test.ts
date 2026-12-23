import { describe, expect, it } from "vitest";
import { countTtsChars } from "./measure.js";

// Locked verifier test (run 20261223-2357-cost, subtask S4). Do not edit.

describe("measure", () => {
  it("countTtsChars counts Unicode code points", () => {
    expect(countTtsChars("Hello!")).toBe(6);
    expect(countTtsChars("")).toBe(0);
    expect(countTtsChars("a\u{1F600}b")).toBe(3);
    expect(countTtsChars("Your order 1 0 4 2 has shipped.")).toBe(31);
  });
});
