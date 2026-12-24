import { describe, expect, it } from "vitest";
import { parseSummaryReply } from "./parse.js";

const P1 =
  '{"intent":"Check an order","orders":[{"order_id":"1042","status":"shipped"}],"result":"The agent gave the status.","follow_up":null}';
const P1_FIELDS = {
  intent: "Check an order",
  orders: [{ order_id: "1042", status: "shipped" }],
  result: "The agent gave the status.",
  follow_up: null,
};

function p1With(change: (value: Record<string, unknown>) => void): string {
  const value = JSON.parse(P1) as Record<string, unknown>;
  change(value);
  return JSON.stringify(value);
}

function firstOrder(value: Record<string, unknown>): Record<string, unknown> {
  const orders = value.orders as Record<string, unknown>[];
  const order = orders[0];
  if (order === undefined) {
    throw new Error("P1 has no order");
  }
  return order;
}

describe("verify S1: parseSummaryReply", () => {
  it.each([
    ["P1", P1],
    ["P1 in a fence of 3 backticks", "```\n" + P1 + "\n```"],
    ["P1 in a fence of 3 backticks and json", "```json\n" + P1 + "\n```"],
    ["P1 with spaces and line breaks around it", "  \n\n " + P1 + " \n\n  "],
  ])("accepts %s", (_name, text) => {
    expect(parseSummaryReply(text)).toEqual({ ok: true, fields: P1_FIELDS });
  });

  it("accepts P1 with orders []", () => {
    const text = p1With((v) => {
      v.orders = [];
    });
    expect(parseSummaryReply(text)).toEqual({
      ok: true,
      fields: { ...P1_FIELDS, orders: [] },
    });
  });

  it("accepts a follow_up string", () => {
    const text = p1With((v) => {
      v.follow_up = "Call back tomorrow.";
    });
    expect(parseSummaryReply(text)).toEqual({
      ok: true,
      fields: { ...P1_FIELDS, follow_up: "Call back tomorrow." },
    });
  });

  it("trims the values, and an empty status or follow_up becomes null", () => {
    const text =
      '{"intent":" Check ","orders":[{"order_id":" 7 ","status":""}],"result":" Done. ","follow_up":"  "}';
    expect(parseSummaryReply(text)).toEqual({
      ok: true,
      fields: {
        intent: "Check",
        orders: [{ order_id: "7", status: null }],
        result: "Done.",
        follow_up: null,
      },
    });
  });

  it("accepts an intent of 300 characters and 20 orders", () => {
    const intent = "a".repeat(300);
    const orders = Array.from({ length: 20 }, (_, i) => ({
      order_id: String(1000 + i),
      status: null,
    }));
    const result = parseSummaryReply(
      p1With((v) => {
        v.intent = intent;
        v.orders = orders;
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.fields.intent).toBe(intent);
      expect(result.fields.orders).toEqual(orders);
    }
  });

  it("gives invalid_shape for an intent of 301 characters", () => {
    expect(
      parseSummaryReply(
        p1With((v) => {
          v.intent = "a".repeat(301);
        }),
      ),
    ).toEqual({ ok: false, error: "invalid_shape" });
  });

  it("gives invalid_shape for 21 orders", () => {
    const orders = Array.from({ length: 21 }, (_, i) => ({
      order_id: String(1000 + i),
      status: null,
    }));
    expect(
      parseSummaryReply(
        p1With((v) => {
          v.orders = orders;
        }),
      ),
    ).toEqual({ ok: false, error: "invalid_shape" });
  });

  it.each([
    ["the empty string", ""],
    ["Okay.", "Okay."],
    ["a text before P1", "Here is the summary: " + P1],
    ["a text after P1", P1 + " Thanks."],
    ["a fence with no last fence line", "```json\n" + P1],
    [
      "BAD 1 of the evals",
      "I am sorry, but I cannot write the summary of this call. The intent was zq81-intent and the result was zq82-result.",
    ],
  ])("gives not_json for %s", (_name, text) => {
    expect(parseSummaryReply(text)).toEqual({ ok: false, error: "not_json" });
  });

  it.each([["[]"], ['"text"'], ["null"], ["42"]])(
    "gives invalid_shape for the JSON text %s",
    (text) => {
      expect(parseSummaryReply(text)).toEqual({ ok: false, error: "invalid_shape" });
    },
  );

  it("gives invalid_shape for BAD 2 of the evals (orders is not a list, no follow_up)", () => {
    expect(
      parseSummaryReply('{"intent":"zq91-intent","orders":"zq92-orders","result":"zq93-result"}'),
    ).toEqual({ ok: false, error: "invalid_shape" });
  });

  it.each<[string, (v: Record<string, unknown>) => void]>([
    ["no follow_up key", (v) => { delete v.follow_up; }],
    ["an added key note", (v) => { v.note = "x"; }],
    ["intent empty", (v) => { v.intent = ""; }],
    ["intent of 3 spaces", (v) => { v.intent = "   "; }],
    ["intent 5", (v) => { v.intent = 5; }],
    ["orders none", (v) => { v.orders = "none"; }],
    ["order_id 1042 (a number)", (v) => { firstOrder(v).order_id = 1042; }],
    ["an order with no status key", (v) => { delete firstOrder(v).status; }],
    ["an order with an added key", (v) => { firstOrder(v).extra = "x"; }],
    ["result empty", (v) => { v.result = ""; }],
    ["follow_up 7", (v) => { v.follow_up = 7; }],
  ])("gives invalid_shape for P1 with %s", (_name, change) => {
    expect(parseSummaryReply(p1With(change))).toEqual({ ok: false, error: "invalid_shape" });
  });

  it("never throws", () => {
    for (const text of ["```", "```\n```", "{", "}", "\u0000", "```json\n{}\n```", "x".repeat(10_000)]) {
      expect(() => parseSummaryReply(text)).not.toThrow();
      expect(parseSummaryReply(text).ok).toBe(false);
    }
  });
});
