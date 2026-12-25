// Locked test of S4 (run 20261225-0458-evalfix): rule G28, a goodbye turn does not force a tool call.
// The verifier wrote this file from the plan, before the code. Do not change it.
import { describe, expect, it } from "vitest";
import { detectClosingTurn } from "../pipeline/closing-turn.js";
import { resolveTurnToolChoice } from "./executors/llm.js";

const GOODBYE = "Perfect, thanks for checking order 1089. Bye!";

describe("detectClosingTurn (G28)", () => {
  it.each([
    GOODBYE,
    "Thanks. That's all.",
    "That\u2019s all, goodbye.",
    "Have a nice day.",
    "Okay, take care.",
    "See you later.",
    "Good bye.",
    "OK, that is all.",
    "That will be all, thanks.",
    "Have a great weekend.",
    "Thanks,   see   you.",
  ])("is true for %j", (text) => {
    expect(detectClosingTurn(text)).toBe(true);
  });

  it.each([
    "Where is order 1089?",
    "Bye for now, but where is order 1089?",
    "Check order 1089.",
    "I want to buy a keyboard.",
    "",
    "Is that all?",
    "Maybe later.",
  ])("is false for %j", (text) => {
    expect(detectClosingTurn(text)).toBe(false);
  });
});

describe("resolveTurnToolChoice with a closing turn (G28)", () => {
  const first = { isFollowUp: false, hasTools: true } as const;

  it("gives auto for a goodbye turn that names a known order", () => {
    expect(resolveTurnToolChoice({ ...first, turnUserText: GOODBYE, knownOrderIds: ["1089"] })).toBe("auto");
  });

  it("gives required for a status question that names an order", () => {
    expect(resolveTurnToolChoice({ ...first, turnUserText: "Where is order 1089?", knownOrderIds: [] })).toBe("required");
    expect(resolveTurnToolChoice({ ...first, turnUserText: "Where is order 1089?", knownOrderIds: ["1089"] })).toBe(
      "required",
    );
  });

  it("keeps rule G21 for a check again request", () => {
    const text = "Can you check my order again?";
    expect(resolveTurnToolChoice({ ...first, turnUserText: text, knownOrderIds: ["1042"] })).toBe("required");
    expect(resolveTurnToolChoice({ ...first, turnUserText: text, knownOrderIds: [] })).toBe("auto");
    expect(resolveTurnToolChoice({ ...first, turnUserText: text, knownOrderIds: ["1042", "1089"] })).toBe("auto");
  });

  it("gives auto for a follow-up request and with no tools", () => {
    expect(
      resolveTurnToolChoice({ isFollowUp: true, hasTools: true, turnUserText: "Where is order 1089?", knownOrderIds: [] }),
    ).toBe("auto");
    expect(
      resolveTurnToolChoice({ isFollowUp: false, hasTools: false, turnUserText: "Where is order 1089?", knownOrderIds: [] }),
    ).toBe("auto");
  });
});
