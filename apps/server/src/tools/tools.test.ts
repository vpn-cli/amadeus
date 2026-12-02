import { describe, expect, it } from "vitest";
import { SEEDED_ORDERS } from "./order-status.js";
import { AppToolExecutor, TOOLS_V3_DEFINITIONS } from "./registry.js";

describe("tools-v3 registry", () => {
  it("exposes strict tools-v3 JSON schemas matching DESIGN.md", () => {
    expect(TOOLS_V3_DEFINITIONS.map((d) => d.name)).toEqual([
      "get_order_status",
      "get_current_time",
    ]);
    expect(TOOLS_V3_DEFINITIONS[1]!.parametersJsonSchema).toEqual({
      type: "object",
      properties: {},
      additionalProperties: false,
    });
  });

  it("executes get_current_time using session timezone and strict empty args", async () => {
    const fixedNow = Date.UTC(2026, 10, 29, 9, 30, 0); // 15:00 in Asia/Kolkata
    const executor = new AppToolExecutor({ wallNow: () => fixedNow });

    const res = await executor.execute("get_current_time", "{}", {
      sessionId: "s-1",
      timezone: "Asia/Kolkata",
      signal: new AbortController().signal,
    });
    expect(res).toMatchObject({
      timezone: "Asia/Kolkata",
      formatted_time: "3:00 PM",
    });

    await expect(
      executor.execute(
        "get_current_time",
        '{"timezone":"UTC"}',
        {
          sessionId: "s-1",
          timezone: "UTC",
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toThrow(/Invalid arguments/);
  });

  it("seeds 3 orders including 1042 and returns not_found for unknown order_id (I13)", async () => {
    expect(Object.keys(SEEDED_ORDERS)).toHaveLength(3);
    expect(SEEDED_ORDERS["1042"]).toBeDefined();

    const executor = new AppToolExecutor();
    const ctx = {
      sessionId: "s-1",
      timezone: "Asia/Kolkata",
      signal: new AbortController().signal,
    };

    const known = await executor.execute(
      "get_order_status",
      '{"order_id":"#1042"}',
      ctx,
    );
    expect(known).toMatchObject({
      found: true,
      order_id: "1042",
      status: "in_transit",
    });

    const missing = await executor.execute(
      "get_order_status",
      '{"order_id":"9999"}',
      ctx,
    );
    expect(missing).toEqual({
      found: false,
      order_id: "9999",
      status: "not_found",
      message: "Order 9999 was not found.",
    });
  });
});
