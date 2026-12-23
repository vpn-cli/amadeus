import { describe, expect, it } from "vitest";
import type { ToolResultRecord } from "../turn-result.js";
import { routeTurn, type RouteTurnInput } from "./route.js";

const RESULT: ToolResultRecord = {
  name: "get_order_status",
  args: { order_id: "1042" },
  resultJson: '{"status":"in_transit"}',
  ok: true,
};
const PASSED = [{ pass: true }, { pass: true }];
const ONE_FAILED = [{ pass: true }, { pass: false }];

describe("routeTurn", () => {
  it("gives judge for a turn with a tool result, a reply and no failed check", () => {
    expect(routeTurn({ reply: "Order 1042 is in transit.", toolResults: [RESULT], checks: PASSED }, true)).toBe("judge");
    expect(routeTurn({ reply: "Order 1042 is in transit.", toolResults: [RESULT], checks: [] }, true)).toBe("judge");
    expect(routeTurn({ reply: "Both are in transit.", toolResults: [RESULT, RESULT], checks: PASSED }, true)).toBe(
      "judge",
    );
  });

  it("gives the first reason that applies", () => {
    const turns: RouteTurnInput[] = [
      { reply: "Order 1042 is in transit.", toolResults: [RESULT], checks: PASSED },
      { reply: "Order 1042 is in transit.", toolResults: [RESULT], checks: [] },
      { reply: "", toolResults: [], checks: ONE_FAILED },
      { reply: "  ", toolResults: [RESULT], checks: ONE_FAILED },
      { reply: "Order 1042 is in transit.", toolResults: [RESULT], checks: ONE_FAILED },
    ];
    for (const turn of turns) {
      expect(routeTurn(turn, false)).toBe("scenario_not_run");
    }

    expect(routeTurn({ reply: "Order 1042 is in transit.", toolResults: [], checks: PASSED }, true)).toBe(
      "no_tool_result",
    );
    expect(routeTurn({ reply: "", toolResults: [], checks: ONE_FAILED }, true)).toBe("no_tool_result");

    expect(routeTurn({ reply: " \n\t ", toolResults: [RESULT], checks: PASSED }, true)).toBe("no_reply");
    expect(routeTurn({ reply: " \n\t ", toolResults: [RESULT], checks: ONE_FAILED }, true)).toBe("no_reply");

    expect(routeTurn({ reply: "Order 1042 is in transit.", toolResults: [RESULT], checks: ONE_FAILED }, true)).toBe(
      "failed_check",
    );
    expect(routeTurn({ reply: "Order 1042 is in transit.", toolResults: [RESULT], checks: [{ pass: false }] }, true)).toBe(
      "failed_check",
    );

    expect(routeTurn({ reply: "Order 1042 is in transit.", toolResults: [RESULT], checks: PASSED }, true)).toBe("judge");
    expect(routeTurn({ reply: "Order 1042 is in transit.", toolResults: [RESULT], checks: [] }, true)).toBe("judge");
  });
});
