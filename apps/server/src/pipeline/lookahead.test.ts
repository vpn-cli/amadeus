import { describe, expect, it } from "vitest";
import { G16bLookahead } from "./lookahead.js";

describe("G16bLookahead (DESIGN §3.2)", () => {
  it("holds sentence 1 until the next non-whitespace content delta arrives", () => {
    const lookahead = new G16bLookahead();

    expect(lookahead.pushToken("Your order 1042 has shipped.")).toEqual([]);
    expect(lookahead.pushToken(" ")).toEqual([]);
    expect(lookahead.hasReleasedReply).toBe(false);

    // Next content token releases held sentence 1 immediately.
    expect(lookahead.pushToken("It")).toEqual([
      "Your order 1042 has shipped.",
    ]);
    expect(lookahead.hasReleasedReply).toBe(true);

    // Subsequent sentences release immediately once reply path is active.
    expect(lookahead.pushToken(" arrives tomorrow. Need")).toEqual([
      "It arrives tomorrow.",
    ]);
    expect(lookahead.finish()).toEqual(["Need"]);
  });

  it("turns held completed sentence (plus optional whitespace) into preToolText on tool_call", () => {
    const lookahead = new G16bLookahead();

    expect(lookahead.pushToken("Sure, let me check that. ")).toEqual([]);
    // Pure trailing whitespace must not release held sentence prematurely.
    expect(lookahead.pushToken("  ")).toEqual([]);
    expect(lookahead.hasReleasedReply).toBe(false);

    expect(lookahead.onToolCall()).toEqual({
      preToolText: "Sure, let me check that.",
      alreadyReleased: false,
    });
    expect(lookahead.hasReleasedReply).toBe(false);
    expect(lookahead.finish()).toEqual([]);
  });

  it("turns buffered partial tail without a sentence end into preToolText on tool_call", () => {
    const lookahead = new G16bLookahead();

    expect(lookahead.pushToken("Checking now, ")).toEqual([]);
    expect(lookahead.pushToken("one second")).toEqual([]);
    expect(lookahead.onToolCall()).toEqual({
      preToolText: "Checking now, one second",
      alreadyReleased: false,
    });
  });

  it("releases a single-sentence reply cleanly on finish", () => {
    const lookahead = new G16bLookahead();

    expect(lookahead.pushToken("Today is Tuesday.")).toEqual([]);
    expect(lookahead.finish()).toEqual(["Today is Tuesday."]);
    expect(lookahead.hasReleasedReply).toBe(true);
  });

  it("reports alreadyReleased when a late tool_call arrives after reply text", () => {
    const lookahead = new G16bLookahead();

    expect(lookahead.pushToken("First sentence. Second")).toEqual([]);
    expect(lookahead.pushToken(" part.")).toEqual(["First sentence."]);
    expect(lookahead.onToolCall()).toEqual({
      preToolText: "",
      alreadyReleased: true,
    });
  });
});
