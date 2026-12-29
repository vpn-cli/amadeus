import { describe, expect, it } from "vitest";
import { cell } from "./card.js";

describe("cell", () => {
  it("escapes a backslash and a bar, and gives one line", () => {
    expect(cell("a|b\nc \\| d")).toBe("a\\|b c \\\\\\| d");
  });
});
