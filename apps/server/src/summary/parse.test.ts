import { describe, expect, it } from "vitest";
import {
  parseSummaryReply,
  SUMMARY_MAX_FOLLOW_UP_CHARS,
  SUMMARY_MAX_ORDER_ID_CHARS,
  SUMMARY_MAX_ORDER_STATUS_CHARS,
  SUMMARY_MAX_RESULT_CHARS,
} from "./parse.js";

const P1 =
  '{"intent":"Check an order","orders":[{"order_id":"1042","status":"shipped"}],"result":"The agent gave the status.","follow_up":null}';
const P1_FIELDS = {
  intent: "Check an order",
  orders: [{ order_id: "1042", status: "shipped" }],
  result: "The agent gave the status.",
  follow_up: null,
};

function changed(change: (v: Record<string, unknown>) => void): string {
  const value = JSON.parse(P1) as Record<string, unknown>;
  change(value);
  return JSON.stringify(value);
}

function setOrder(field: string, value: unknown): string {
  return changed((v) => {
    v.orders = [{ order_id: "1042", status: "shipped", [field]: value }];
  });
}

const INVALID = { ok: false, error: "invalid_shape" };
const NOT_JSON = { ok: false, error: "not_json" };

describe("parseSummaryReply", () => {
  it.each([
    P1,
    "```\n" + P1 + "\n```",
    "```json\n" + P1 + "\n```",
    "```json\r\n" + P1 + "\r\n```",
    "\n  " + P1 + "\n\n ",
  ])("accepts P1 in the form %#", (text) => {
    expect(parseSummaryReply(text)).toEqual({ ok: true, fields: P1_FIELDS });
  });

  it("accepts orders [] and a follow_up string", () => {
    expect(
      parseSummaryReply(
        changed((v) => {
          v.orders = [];
          v.follow_up = " Send a refund. ";
        }),
      ),
    ).toEqual({ ok: true, fields: { ...P1_FIELDS, orders: [], follow_up: "Send a refund." } });
  });

  it("trims values and changes an empty status or follow_up to null", () => {
    expect(
      parseSummaryReply(
        '{"intent":" Check ","orders":[{"order_id":" 7 ","status":""}],"result":" Done. ","follow_up":"  "}',
      ),
    ).toEqual({
      ok: true,
      fields: { intent: "Check", orders: [{ order_id: "7", status: null }], result: "Done.", follow_up: null },
    });
  });

  it("applies the length limits after the trim", () => {
    const ok = (text: string) => parseSummaryReply(text).ok;
    expect(ok(changed((v) => { v.intent = " " + "a".repeat(300) + " "; }))).toBe(true);
    expect(ok(changed((v) => { v.intent = "a".repeat(301); }))).toBe(false);
    expect(ok(changed((v) => { v.result = "r".repeat(SUMMARY_MAX_RESULT_CHARS); }))).toBe(true);
    expect(ok(changed((v) => { v.result = "r".repeat(SUMMARY_MAX_RESULT_CHARS + 1); }))).toBe(false);
    expect(ok(changed((v) => { v.follow_up = "f".repeat(SUMMARY_MAX_FOLLOW_UP_CHARS); }))).toBe(true);
    expect(ok(changed((v) => { v.follow_up = "f".repeat(SUMMARY_MAX_FOLLOW_UP_CHARS + 1); }))).toBe(false);
    expect(ok(setOrder("order_id", "1".repeat(SUMMARY_MAX_ORDER_ID_CHARS)))).toBe(true);
    expect(ok(setOrder("order_id", "1".repeat(SUMMARY_MAX_ORDER_ID_CHARS + 1)))).toBe(false);
    expect(ok(setOrder("status", "s".repeat(SUMMARY_MAX_ORDER_STATUS_CHARS)))).toBe(true);
    expect(ok(setOrder("status", "s".repeat(SUMMARY_MAX_ORDER_STATUS_CHARS + 1)))).toBe(false);
  });

  it("accepts 20 orders and refuses 21", () => {
    const orders = (n: number) => Array.from({ length: n }, (_, i) => ({ order_id: `${i + 1}`, status: null }));
    expect(parseSummaryReply(changed((v) => { v.orders = orders(20); })).ok).toBe(true);
    expect(parseSummaryReply(changed((v) => { v.orders = orders(21); }))).toEqual(INVALID);
  });

  it.each([
    "",
    "   ",
    "Okay.",
    "Here is the summary: " + P1,
    P1 + " Thanks.",
    "```json\n" + P1,
    "```js\n" + P1 + "\n```",
    "```json\n" + P1 + "\n```\nmore",
    "```",
    "{",
  ])("gives not_json for case %#", (text) => {
    expect(parseSummaryReply(text)).toEqual(NOT_JSON);
  });

  it.each(["[]", '"text"', "null", "42", "true", "{}"])("gives invalid_shape for %s", (text) => {
    expect(parseSummaryReply(text)).toEqual(INVALID);
  });

  it.each<[string, string]>([
    ["no follow_up key", changed((v) => { delete v.follow_up; })],
    ["an added key", changed((v) => { v.note = "x"; })],
    ["intent empty", changed((v) => { v.intent = ""; })],
    ["intent blank", changed((v) => { v.intent = "   "; })],
    ["intent a number", changed((v) => { v.intent = 5; })],
    ["intent null", changed((v) => { v.intent = null; })],
    ["orders a string", changed((v) => { v.orders = "none"; })],
    ["orders an object", changed((v) => { v.orders = { order_id: "1" }; })],
    ["an order that is not an object", changed((v) => { v.orders = ["1042"]; })],
    ["an order that is null", changed((v) => { v.orders = [null]; })],
    ["order_id a number", setOrder("order_id", 1042)],
    ["order_id blank", setOrder("order_id", "  ")],
    ["status a number", setOrder("status", 3)],
    ["an order with no status", changed((v) => { v.orders = [{ order_id: "1042" }]; })],
    ["an order with an added key", setOrder("extra", "x")],
    ["result empty", changed((v) => { v.result = ""; })],
    ["follow_up a number", changed((v) => { v.follow_up = 7; })],
  ])("gives invalid_shape for P1 with %s", (_name, text) => {
    expect(parseSummaryReply(text)).toEqual(INVALID);
  });
});
