// Locked test of S3 (run 20261225-0458-evalfix): rule G27, an order ID in digit groups is one ID.
// The verifier wrote this file from the plan, before the code. Do not change it.
import { describe, expect, it } from "vitest";
import { extractOrderIdsFromUserText } from "../pipeline/order-intent.js";
import { normalizeOrderId } from "./order-status.js";
import { AppToolExecutor } from "./registry.js";

const ctx = () => ({
  sessionId: "s-locked",
  timezone: "Asia/Kolkata",
  signal: new AbortController().signal,
});

describe("extractOrderIdsFromUserText digit groups (G27)", () => {
  it.each<[string, string[]]>([
    ["Check order 451 289, please.", ["451289"]],
    ["My order is 1 0 8 9. Has it been delivered?", ["1089"]],
    ["check order 1 0 4 2", ["1042"]],
    ["order 451-289", ["451289"]],
    ["order 10 42", ["1042"]],
    ["Where is order 1042 2 days late", ["1042"]],
    ["order 1042 1089", ["1042"]],
    ["Check order #451289 and order 1042 again.", ["451289", "1042"]],
    ["What's the status of order 1042?", ["1042"]],
    ["Can you check my order from 2 days ago?", []],
  ])("%j gives %j", (text, expected) => {
    expect(extractOrderIdsFromUserText(text)).toEqual(expected);
  });
});

describe("normalizeOrderId (G27)", () => {
  it.each<[string, string]>([
    ["451 289", "451289"],
    [" 451-289 ", "451289"],
    ["451\u2013289", "451289"],
    ["451\u2010289", "451289"],
    ["451\u2015289", "451289"],
    ["#1042", "1042"],
    ["1 0 8 9", "1089"],
    ["4 5 1 2 8 9", "451289"],
    [" 451289 ", "451289"],
    ["KX4417", "KX4417"],
    ["1042", "1042"],
  ])("%j gives %j", (raw, expected) => {
    expect(normalizeOrderId(raw)).toBe(expected);
  });
});

describe("get_order_status with an ID in digit groups (G27)", () => {
  it.each(["451 289", "451-289", "4 5 1 2 8 9", " 451289 ", "#451289"])(
    "finds the seeded order 451289 for %j",
    async (orderId) => {
      const result = await new AppToolExecutor().execute(
        "get_order_status",
        JSON.stringify({ order_id: orderId }),
        ctx(),
      );
      expect(result).toMatchObject({ found: true, order_id: "451289", eta: "Friday" });
    },
  );

  it.each<[string, string]>([
    ["10 42", "1042"],
    ["1089", "1089"],
  ])("finds the seeded order for %j", async (orderId, id) => {
    const result = await new AppToolExecutor().execute(
      "get_order_status",
      JSON.stringify({ order_id: orderId }),
      ctx(),
    );
    expect(result).toMatchObject({ found: true, order_id: id });
  });

  it("gives the normalized ID in a not-found result", async () => {
    const result = await new AppToolExecutor().execute("get_order_status", '{"order_id":"99 99"}', ctx());
    expect(result).toEqual({
      found: false,
      order_id: "9999",
      status: "not_found",
      message: "Order 9999 was not found.",
    });
  });

  it.each(["451 288", "9999", "45 12"])("gives not_found for %j", async (orderId) => {
    const result = await new AppToolExecutor().execute(
      "get_order_status",
      JSON.stringify({ order_id: orderId }),
      ctx(),
    );
    expect(result).toMatchObject({ found: false, status: "not_found" });
  });

  it("keeps the results of today for #1042 and 9999", async () => {
    const executor = new AppToolExecutor();
    expect(await executor.execute("get_order_status", '{"order_id":"#1042"}', ctx())).toMatchObject({
      found: true,
      order_id: "1042",
      status: "in_transit",
    });
    expect(await executor.execute("get_order_status", '{"order_id":"9999"}', ctx())).toEqual({
      found: false,
      order_id: "9999",
      status: "not_found",
      message: "Order 9999 was not found.",
    });
  });

  it("finds a custom order with letters as before", async () => {
    const executor = new AppToolExecutor({
      orders: {
        KX4417: {
          found: true,
          order_id: "KX4417",
          status: "processing",
          item: "Desk Lamp",
          carrier: "Delhivery",
          eta: "Monday",
        },
      },
    });
    expect(await executor.execute("get_order_status", '{"order_id":"KX4417"}', ctx())).toMatchObject({
      found: true,
      order_id: "KX4417",
    });
  });
});
