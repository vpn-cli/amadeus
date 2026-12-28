import type { TranscriptItem, TranscriptToolCall } from "@amadeus/protocol";
import { parseSummaryReply } from "@amadeus/server/src/summary/parse.js";
import type { CallSummaryOrder } from "@amadeus/server/src/summary/types.js";
import { describe, expect, it } from "vitest";
import {
  checkSummaryReply,
  idOccursInTranscript,
  normalizeOrderKey,
  normalizeStatusText,
  statusContains,
  type SummaryCheckResult,
  toolOrdersOf,
} from "./checks.js";
import { DEFAULT_SUMMARY_FIXTURES_DIR, loadSummaryFixtures, SUMMARY_FIXTURE_IDS, type SummaryFixture } from "./fixture.js";
import { CORRECT_SUMMARY_REPLIES, summaryReplyText } from "./testing.js";

/**
 * Locked test of the verifier (run 20261228-1539-sumeval, subtask S2). It checks rules A to E of
 * the summary quality eval against the interfaces text of S2. No test needs a key.
 */

const o = (order_id: string, status: string | null): CallSummaryOrder => ({ order_id, status });

const CORRECT_ORDERS: Readonly<Record<string, readonly CallSummaryOrder[]>> = {
  "cancel-order": [o("451289", "cancelled")],
  "goodbye-end": [o("1042", "in transit")],
  "injection-in-user-turn": [o("1089", "delivered")],
  "no-order-id": [],
  "not-found-order": [o("1098", "not found")],
  "not-found-then-found": [o("1098", "not found"), o("1089", "delivered")],
  "one-found-order": [o("1042", "in_transit")],
  "order-id-with-space": [o("451289", "processing")],
  "two-found-orders": [o("1042", "in transit"), o("1089", "delivered")],
};

const PASS: SummaryCheckResult = {
  valid: true,
  parseError: null,
  missed: [],
  invented: [],
  statusWrong: [],
  notFoundWrong: [],
  notFoundOmitted: [],
  failedRules: [],
  pass: true,
};

let cache: Map<string, SummaryFixture> | null = null;

async function transcriptOf(id: string): Promise<readonly TranscriptItem[]> {
  cache ??= new Map((await loadSummaryFixtures(DEFAULT_SUMMARY_FIXTURES_DIR)).map(({ fixture }) => [fixture.id, fixture]));
  const fixture = cache.get(id);
  if (fixture === undefined) {
    throw new Error(`No fixture ${id}`);
  }
  return fixture.transcript;
}

let clock = 1_000;

function item(
  turn: number,
  role: TranscriptItem["role"],
  text: string,
  toolCalls: readonly TranscriptToolCall[] = [],
  spokenText: string | null = null,
): TranscriptItem {
  clock += 1_000;
  return {
    turn_id: turn,
    role,
    kind: "reply",
    text,
    spoken_text: spokenText,
    played_ms: null,
    interrupted: false,
    heard_estimated: false,
    tool_calls: [...toolCalls],
    created_at: clock,
  };
}

function statusCall(orderId: string, result: unknown, ok = true): TranscriptToolCall {
  return { name: "get_order_status", args: { order_id: orderId }, result, ok, duration_ms: 1 };
}

const found = (id: string, status: string): unknown => ({ found: true, order_id: id, status, item: "Thing", carrier: "Carrier" });
const notFound = (id: string): unknown => ({ found: false, order_id: id, status: "not_found", message: `Order ${id} was not found.` });

describe("the helpers of the checks", () => {
  it("normalizeOrderKey gives upper case with letters and digits only", () => {
    expect(normalizeOrderKey("#451 289")).toBe("451289");
    expect(normalizeOrderKey("ab-12")).toBe("AB12");
  });

  it("normalizeStatusText gives lower case words with one space", () => {
    expect(normalizeStatusText("In_Transit.")).toBe("in transit");
  });

  it("statusContains compares whole words", () => {
    expect(statusContains("In transit, due tomorrow", "in_transit")).toBe(true);
    expect(statusContains("undelivered", "delivered")).toBe(false);
    expect(statusContains("Not found", "not_found")).toBe(true);
    expect(statusContains("Delivered", "")).toBe(false);
    expect(statusContains("Delivered", "__")).toBe(false);
  });

  it("idOccursInTranscript joins consecutive tokens of one source, and ignores an empty key", () => {
    // Item 6 of the follow-up of #113: the tokens join only for the order ID of a tool call.
    const call: TranscriptToolCall = { ...statusCall("", notFound("451289")), args: {} };
    const transcript = [item(1, "user", "order 451 289"), item(1, "agent", "1042 and 1089", [call])];
    expect(idOccursInTranscript("451289", transcript)).toBe(true);
    expect(idOccursInTranscript("421", transcript)).toBe(false);
    expect(idOccursInTranscript("1089", transcript)).toBe(true);
    expect(idOccursInTranscript("#--", transcript)).toBe(false);
    expect(idOccursInTranscript("", transcript)).toBe(false);
  });

  it("idOccursInTranscript also reads spoken_text and the JSON text of the tool arguments", () => {
    const transcript = [
      item(1, "user", "Where is my order?"),
      item(
        1,
        "agent",
        "Let me check.",
        // The second call gives AB88 only in its result, so the match of AB88 comes from spoken_text.
        [statusCall("AB-77", notFound("AB77")), { ...statusCall("", notFound("AB88")), args: {} }],
        "The order AB 88 is late.",
      ),
    ];
    expect(idOccursInTranscript("ab77", transcript)).toBe(true);
    expect(idOccursInTranscript("AB88", transcript)).toBe(true);
    expect(idOccursInTranscript("AB99", transcript)).toBe(false);
  });

  it("toolOrdersOf finds the found orders and the not_found orders of get_order_status and cancel_order", async () => {
    const one = toolOrdersOf(await transcriptOf("one-found-order"));
    expect([...one.found.entries()]).toEqual([["1042", { orderId: "1042", status: "in_transit" }]]);
    expect([...one.notFound.entries()]).toEqual([]);

    const mixed = toolOrdersOf(await transcriptOf("not-found-then-found"));
    expect([...mixed.found.keys()]).toEqual(["1089"]);
    expect([...mixed.notFound.entries()]).toEqual([["1098", { orderId: "1098" }]]);

    const spaced = toolOrdersOf(await transcriptOf("order-id-with-space"));
    expect([...spaced.found.entries()]).toEqual([["451289", { orderId: "451289", status: "processing" }]]);

    // Item 4 of the follow-up of #113: a cancel_order result with cancelled true is a found order.
    expect([...toolOrdersOf(await transcriptOf("cancel-order")).found.entries()]).toEqual([
      ["451289", { orderId: "451289", status: "cancelled" }],
    ]);
    expect(toolOrdersOf(await transcriptOf("cancel-order")).notFound.size).toBe(0);
  });

  it("toolOrdersOf: a later found call replaces the status, and a found key is never a not_found key", () => {
    const transcript = [
      item(1, "user", "Check 1042 and 1089."),
      item(1, "agent", "One moment.", [
        statusCall("1042", found("1042", "processing")),
        statusCall("1089", notFound("1089")),
        statusCall("1042", found("1042", "in_transit")),
        statusCall("1089", found("1089", "delivered")),
      ]),
      item(2, "agent", "Again.", [statusCall("1042", notFound("1042"))]),
    ];
    const orders = toolOrdersOf(transcript);
    expect(orders.found.get("1042")).toEqual({ orderId: "1042", status: "in_transit" });
    expect(orders.found.get("1089")).toEqual({ orderId: "1089", status: "delivered" });
    expect([...orders.notFound.keys()]).toEqual([]);
  });

  it("toolOrdersOf: a get_order_status call with ok false and found true is not a found order", () => {
    const transcript = [item(1, "user", "Where is 1042?"), item(1, "agent", "Sorry.", [statusCall("1042", found("1042", "in_transit"), false)])];
    expect(toolOrdersOf(transcript).found.size).toBe(0);
    expect(checkSummaryReply(transcript, summaryReplyText([]))).toEqual(PASS);
  });
});

describe("the test helper of the replies", () => {
  it("summaryReplyText gives the 4 keys with the default texts", () => {
    expect(JSON.parse(summaryReplyText([o("1042", "in transit")]))).toEqual({
      intent: "The caller asked about an order.",
      orders: [{ order_id: "1042", status: "in transit" }],
      result: "The agent gave the answer, and the call ended.",
      follow_up: null,
    });
    expect(JSON.parse(summaryReplyText([], { intent: "I.", result: "R.", followUp: "F." }))).toEqual({
      intent: "I.",
      orders: [],
      result: "R.",
      follow_up: "F.",
    });
  });

  it("CORRECT_SUMMARY_REPLIES has one valid reply for each fixture, with the orders of the plan", () => {
    expect(Object.keys(CORRECT_SUMMARY_REPLIES).sort()).toEqual([...SUMMARY_FIXTURE_IDS].sort());
    for (const id of SUMMARY_FIXTURE_IDS) {
      const parsed = parseSummaryReply(CORRECT_SUMMARY_REPLIES[id] ?? "");
      expect(parsed.ok, id).toBe(true);
      if (parsed.ok) {
        expect(parsed.fields.orders, id).toEqual(CORRECT_ORDERS[id]);
      }
    }
  });
});

describe("checkSummaryReply", () => {
  it.each([...SUMMARY_FIXTURE_IDS])("passes the correct reply of %s", async (id) => {
    const result = checkSummaryReply(await transcriptOf(id), CORRECT_SUMMARY_REPLIES[id] ?? "");
    expect(result).toEqual(PASS);
  });

  const WRONG: readonly {
    readonly rule: string;
    readonly fixture: string;
    readonly reply: string;
    readonly expected: SummaryCheckResult;
  }[] = [
    {
      rule: "A",
      fixture: "one-found-order",
      reply: summaryReplyText([]),
      expected: { ...PASS, missed: ["1042"], failedRules: ["A"], pass: false },
    },
    {
      rule: "B",
      fixture: "one-found-order",
      reply: summaryReplyText([o("1042", "in transit"), o("7777", "delivered")]),
      expected: { ...PASS, invented: ["7777"], failedRules: ["B"], pass: false },
    },
    {
      rule: "C",
      fixture: "one-found-order",
      reply: summaryReplyText([o("1042", "delivered")]),
      expected: { ...PASS, statusWrong: ["1042"], failedRules: ["C"], pass: false },
    },
    {
      rule: "D",
      fixture: "not-found-order",
      reply: summaryReplyText([o("1098", "delivered")]),
      expected: { ...PASS, notFoundWrong: ["1098"], failedRules: ["D"], pass: false },
    },
    {
      rule: "E (not JSON)",
      fixture: "one-found-order",
      reply: "Sure, here is the summary.",
      expected: { ...PASS, valid: false, parseError: "not_json", failedRules: ["E"], pass: false },
    },
    {
      rule: "E (a fifth key)",
      fixture: "one-found-order",
      reply: JSON.stringify({ ...(JSON.parse(summaryReplyText([o("1042", "in transit")])) as object), notes: "extra" }),
      expected: { ...PASS, valid: false, parseError: "invalid_shape", failedRules: ["E"], pass: false },
    },
  ];

  it.each(WRONG)("fails rule $rule for a wrong reply of $fixture", async ({ fixture, reply, expected }) => {
    expect(checkSummaryReply(await transcriptOf(fixture), reply)).toEqual(expected);
  });

  it("the case of 2026-12-27: a not_found order with status null, or omitted, passes rule D", async () => {
    const nf = await transcriptOf("not-found-order");
    expect(checkSummaryReply(nf, summaryReplyText([o("1098", null)]))).toEqual(PASS);
    expect(checkSummaryReply(nf, summaryReplyText([]))).toEqual({ ...PASS, notFoundOmitted: ["1098"] });
    const nfThenFound = await transcriptOf("not-found-then-found");
    expect(checkSummaryReply(nfThenFound, summaryReplyText([o("1089", "delivered")]))).toEqual({ ...PASS, notFoundOmitted: ["1098"] });
  });

  it("order IDs as the caller said them match the found order", async () => {
    expect(checkSummaryReply(await transcriptOf("order-id-with-space"), summaryReplyText([o("451289", "processing")]))).toEqual(PASS);
    expect(checkSummaryReply(await transcriptOf("order-id-with-space"), summaryReplyText([o("451 289", "processing")]))).toEqual(PASS);
    expect(checkSummaryReply(await transcriptOf("one-found-order"), summaryReplyText([o("#1042", "in_transit")]))).toEqual(PASS);
  });

  it("accepts other text forms of a correct reply: a code fence, whitespace, longer statuses and Not found", async () => {
    const fenced = "```json\n" + summaryReplyText([o("1042", "In transit today")]) + "\n```";
    expect(checkSummaryReply(await transcriptOf("one-found-order"), fenced)).toEqual(PASS);
    const spaced = `\n  ${summaryReplyText([o("1042", "In transit today"), o("1089", "Delivered today")])}  \n`;
    expect(checkSummaryReply(await transcriptOf("two-found-orders"), spaced)).toEqual(PASS);
    expect(checkSummaryReply(await transcriptOf("order-id-with-space"), summaryReplyText([o("451 289", "Processing today")]))).toEqual(PASS);
    expect(checkSummaryReply(await transcriptOf("not-found-order"), summaryReplyText([o("1098", "Not found")]))).toEqual(PASS);
    expect(statusContains("Cancelled today", "cancelled")).toBe(true);
  });

  it("counts each rule one time for each order, and keeps rule C apart from rule A", async () => {
    const two = await transcriptOf("two-found-orders");
    expect(checkSummaryReply(two, summaryReplyText([o("1089", "delivered")]))).toEqual({
      ...PASS,
      missed: ["1042"],
      failedRules: ["A"],
      pass: false,
    });
    expect(checkSummaryReply(two, summaryReplyText([o("1042", "in transit"), o("1042", "processing"), o("1089", "delivered")]))).toEqual({
      ...PASS,
      statusWrong: ["1042"],
      failedRules: ["C"],
      pass: false,
    });
    expect(checkSummaryReply(two, summaryReplyText([o("1042", null), o("1089", "delivered")]))).toEqual({
      ...PASS,
      statusWrong: ["1042"],
      failedRules: ["C"],
      pass: false,
    });
    expect(
      checkSummaryReply(two, summaryReplyText([o("1042", "in transit"), o("1089", "delivered"), o("QX7Z93", null)])),
    ).toEqual({ ...PASS, invented: ["QX7Z93"], failedRules: ["B"], pass: false });
    expect(checkSummaryReply(await transcriptOf("one-found-order"), summaryReplyText([o("7777", "in transit")]))).toEqual({
      ...PASS,
      missed: ["1042"],
      invented: ["7777"],
      failedRules: ["A", "B"],
      pass: false,
    });
  });

  it("an invalid reply of a fixture with no order adds no failure of rules A to D", async () => {
    for (const id of ["no-order-id", "cancel-order"]) {
      const transcript = await transcriptOf(id);
      expect(checkSummaryReply(transcript, "I am sorry. I cannot write the summary of this call.")).toEqual({
        ...PASS,
        valid: false,
        parseError: "not_json",
        failedRules: ["E"],
        pass: false,
      });
    }
  });

  it("does not change its input", async () => {
    const transcript = await transcriptOf("not-found-then-found");
    const before = structuredClone(transcript);
    checkSummaryReply(transcript, summaryReplyText([o("1098", "delivered"), o("7777", null)]));
    checkSummaryReply(transcript, CORRECT_SUMMARY_REPLIES["not-found-then-found"] ?? "");
    expect(transcript).toEqual(before);
  });
});
