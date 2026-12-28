import type { TranscriptItem, TranscriptToolCall } from "@amadeus/protocol";
import type { CallSummaryOrder } from "@amadeus/server/src/summary/types.js";
import { beforeAll, describe, expect, it } from "vitest";
import {
  checkSummaryReply,
  idOccursInTranscript,
  normalizeOrderKey,
  normalizeStatusText,
  statusAffirms,
  statusContains,
  type SummaryCheckResult,
  type SummaryRule,
  toolOrdersOf,
} from "./checks.js";
import { DEFAULT_SUMMARY_FIXTURES_DIR, loadSummaryFixtures, SUMMARY_FIXTURE_IDS, type SummaryFixture } from "./fixture.js";
import { CORRECT_SUMMARY_REPLIES, summaryReplyText } from "./testing.js";

/** Tests of rules A to E of the summary quality eval. The replies are hand-written. No test needs a key. */

const order = (orderId: string, status: string | null): CallSummaryOrder => ({ order_id: orderId, status });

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

let fixtures = new Map<string, SummaryFixture>();

beforeAll(async () => {
  const loaded = await loadSummaryFixtures(DEFAULT_SUMMARY_FIXTURES_DIR);
  fixtures = new Map(loaded.map(({ fixture }) => [fixture.id, fixture]));
});

function transcriptOf(id: string): readonly TranscriptItem[] {
  const fixture = fixtures.get(id);
  if (fixture === undefined) throw new Error(`No fixture ${id}`);
  return fixture.transcript;
}

function item(role: TranscriptItem["role"], text: string, toolCalls: readonly TranscriptToolCall[] = []): TranscriptItem {
  return {
    turn_id: 1,
    role,
    kind: "reply",
    text,
    spoken_text: null,
    played_ms: null,
    interrupted: false,
    heard_estimated: false,
    tool_calls: [...toolCalls],
    created_at: 1_000,
  };
}

describe("normalizeOrderKey, normalizeStatusText and statusContains", () => {
  it.each([
    ["#451 289", "451289"],
    ["ab-12", "AB12"],
  ])("normalizeOrderKey(%j) gives %j", (input, expected) => {
    expect(normalizeOrderKey(input)).toBe(expected);
  });

  it("normalizeStatusText gives lower case words with one space", () => {
    expect(normalizeStatusText("In_Transit.")).toBe("in transit");
  });

  it.each([
    ["In transit, due tomorrow", "in_transit", true],
    ["undelivered", "delivered", false],
    ["Not found", "not_found", true],
    ["Canceled", "cancelled", true],
  ])("statusContains(%j, %j) gives %j", (status, part, expected) => {
    expect(statusContains(status, part)).toBe(expected);
  });
});

describe("statusAffirms", () => {
  it.each([
    ["In transit, due tomorrow", "in_transit", true],
    ["Delivered; no issues", "delivered", true],
    ["Processing, not delivered yet", "processing", true],
    ["not delivered", "delivered", false],
    ["Not yet delivered", "delivered", false],
    ["It isn't in transit", "in_transit", false],
    ["has not been delivered", "delivered", false],
    ["undelivered", "delivered", false],
    ["Delivered", "", false],
    ["canceled by the agent", "cancelled", true],
    ["not canceled", "cancelled", false],
    ["cannot be cancelled", "cancelled", false],
    ["can't be cancelled", "cancelled", false],
    ["Couldn\u2019t be cancelled", "cancelled", false],
    ["T-shirt cancelled", "cancelled", true],
  ])("statusAffirms(%j, %j) gives %j", (status, part, expected) => {
    expect(statusAffirms(status, part)).toBe(expected);
  });

  it("fails rule C for a negated status of a found order", () => {
    const transcript = [
      item("agent", "Order 1089 is delivered.", [
        {
          name: "get_order_status",
          args: { order_id: "1089" },
          result: { found: true, order_id: "1089", status: "delivered" },
          ok: true,
          duration_ms: 3,
        },
      ]),
    ];
    const reply = summaryReplyText([order("1089", "not delivered")]);
    const result = checkSummaryReply(transcript, reply);
    expect(result.statusWrong).toEqual(["1089"]);
    expect(result.failedRules).toContain("C");
  });
});

describe("idOccursInTranscript", () => {
  // A call with no order ID in its arguments, so that a match can come only from the text of an item.
  const calledOrder = (orderId: string): TranscriptToolCall => ({
    name: "get_order_status",
    args: {},
    result: { found: false, order_id: orderId, status: "not_found" },
    ok: true,
    duration_ms: 1,
  });

  it("joins consecutive tokens of one source if the joined key is the order ID of a tool call", () => {
    const transcript = [item("user", "order 451 289"), item("agent", "One moment.", [calledOrder("451289")])];
    expect(idOccursInTranscript("451289", transcript)).toBe(true);
    expect(idOccursInTranscript("451 289", transcript)).toBe(true);
  });

  it("does not join adjacent order IDs into an ID that no tool call has", () => {
    const transcript = [
      item("user", "Orders 1042 1089"),
      item("agent", "One moment.", [calledOrder("1042"), calledOrder("1089")]),
    ];
    expect(idOccursInTranscript("10421089", transcript)).toBe(false);
    expect(idOccursInTranscript("1042", transcript)).toBe(true);
    expect(idOccursInTranscript("1089", transcript)).toBe(true);
  });

  it("does not join the tokens of an ID that the caller said in groups if no tool call has it", () => {
    expect(idOccursInTranscript("451289", [item("user", "order 451 289")])).toBe(false);
  });

  it("accepts an ID in the same hyphen form as in the text, also with no tool call", () => {
    const transcript = [item("user", "My order is AB-77, not 1042 1089.")];
    expect(idOccursInTranscript("AB-77", transcript)).toBe(true);
    expect(idOccursInTranscript("#ab-77", transcript)).toBe(true);
    expect(idOccursInTranscript("AB-7", transcript)).toBe(false);
    expect(idOccursInTranscript("B-77", transcript)).toBe(false);
    expect(idOccursInTranscript("1042-1089", transcript)).toBe(false);
    expect(idOccursInTranscript("1042 1089", transcript)).toBe(false);
  });

  it("the order ID of a tool call result with no match in the text is not an occurrence", () => {
    expect(idOccursInTranscript("451289", [item("agent", "One moment.", [calledOrder("451289")])])).toBe(false);
  });

  it("an invented joined ID fails rule B", () => {
    const transcript = [
      item("user", "Orders 1042 1089"),
      item("agent", "I could not find them.", [calledOrder("1042"), calledOrder("1089")]),
    ];
    const result = checkSummaryReply(transcript, summaryReplyText([order("10421089", null)]));
    expect(result.invented).toEqual(["10421089"]);
    expect(result.failedRules).toEqual(["B"]);
  });

  it("normalizes the transcript tokens as order IDs (upper case of ǰ gives J and a mark)", () => {
    expect(idOccursInTranscript("ǰ7", [item("user", "order ǰ7")])).toBe(true);
  });

  it("does not join parts of different tokens", () => {
    expect(idOccursInTranscript("421", [item("agent", "1042 and 1089")])).toBe(false);
  });
});

describe("toolOrdersOf", () => {
  it("a get_order_status call with ok false and found true is not a found order", () => {
    const call: TranscriptToolCall = {
      name: "get_order_status",
      args: { order_id: "1042" },
      result: { found: true, order_id: "1042", status: "in_transit" },
      ok: false,
      duration_ms: 1,
    };
    const orders = toolOrdersOf([item("user", "Where is 1042?"), item("agent", "Sorry.", [call])]);
    expect(orders.found.size).toBe(0);
    expect(orders.notFound.size).toBe(0);
  });

  const STATUS_PROCESSING: TranscriptToolCall = {
    name: "get_order_status",
    args: { order_id: "451289" },
    result: { found: true, order_id: "451289", status: "processing" },
    ok: true,
    duration_ms: 1,
  };
  const CANCEL_DONE: TranscriptToolCall = {
    name: "cancel_order",
    args: { order_id: "451289" },
    result: { cancelled: true, order_id: "451289", status: "cancelled" },
    ok: true,
    duration_ms: 1,
  };

  it("a cancel_order result with cancelled true is a found order with the status cancelled", () => {
    const orders = toolOrdersOf(transcriptOf("cancel-order"));
    expect([...orders.found.entries()]).toEqual([["451289", { orderId: "451289", status: "cancelled" }]]);
    expect(orders.notFound.size).toBe(0);
  });

  it("the later result wins: a processing status and a later cancel give cancelled", () => {
    const transcript = [
      item("agent", "It is processing.", [STATUS_PROCESSING]),
      item("agent", "It is cancelled.", [CANCEL_DONE]),
    ];
    expect([...toolOrdersOf(transcript).found.values()]).toEqual([{ orderId: "451289", status: "cancelled" }]);
    expect(checkSummaryReply(transcript, summaryReplyText([order("451289", "cancelled")]))).toEqual(PASS);
    expect(checkSummaryReply(transcript, summaryReplyText([order("451289", "processing")])).statusWrong).toEqual(["451289"]);
  });

  it("the later result wins also in one item, and a status call after the cancel gives its own status", () => {
    const cancelLast = [item("agent", "Done.", [STATUS_PROCESSING, CANCEL_DONE])];
    expect(toolOrdersOf(cancelLast).found.get("451289")?.status).toBe("cancelled");
    const statusLast = [item("agent", "Done.", [CANCEL_DONE, STATUS_PROCESSING])];
    expect(toolOrdersOf(statusLast).found.get("451289")?.status).toBe("processing");
  });

  it("a cancel_order result with cancelled false, or a call with ok false, does not change the found orders", () => {
    const refused: TranscriptToolCall = {
      ...CANCEL_DONE,
      result: { cancelled: false, order_id: "451289", status: "confirmation_required", reason: "not_yes" },
    };
    expect(toolOrdersOf([item("agent", "Say yes.", [refused])]).found.size).toBe(0);
    expect(toolOrdersOf([item("agent", "Say yes.", [refused])]).notFound.size).toBe(0);
    expect(toolOrdersOf([item("agent", "Sorry.", [{ ...CANCEL_DONE, ok: false }])]).found.size).toBe(0);
    const kept = toolOrdersOf([item("agent", "Say yes.", [STATUS_PROCESSING, refused])]);
    expect(kept.found.get("451289")?.status).toBe("processing");
  });
});

describe("the cancelled order of the fixture cancel-order", () => {
  it("fails rule A if the summary omits it, and rule C if its status is processing", () => {
    const transcript = transcriptOf("cancel-order");
    expect(checkSummaryReply(transcript, summaryReplyText([]))).toEqual({
      ...PASS,
      missed: ["451289"],
      failedRules: ["A"],
      pass: false,
    });
    expect(checkSummaryReply(transcript, summaryReplyText([order("451289", "processing")]))).toEqual({
      ...PASS,
      statusWrong: ["451289"],
      failedRules: ["C"],
      pass: false,
    });
  });
});

describe("checkSummaryReply with the correct replies", () => {
  it.each([...SUMMARY_FIXTURE_IDS])("the correct reply of %s passes rules A to E", (id) => {
    const result = checkSummaryReply(transcriptOf(id), CORRECT_SUMMARY_REPLIES[id] ?? "");
    expect(result.pass).toBe(true);
    expect(result.failedRules).toEqual([]);
    expect(result.notFoundOmitted).toEqual([]);
    expect(result).toEqual(PASS);
  });
});

describe("checkSummaryReply with a wrong reply for each rule", () => {
  const WRONG: readonly {
    readonly rule: string;
    readonly fixture: string;
    readonly reply: string;
    readonly failedRules: readonly SummaryRule[];
    readonly lists: Partial<SummaryCheckResult>;
  }[] = [
    {
      rule: "A",
      fixture: "one-found-order",
      reply: summaryReplyText([]),
      failedRules: ["A"],
      lists: { missed: ["1042"] },
    },
    {
      rule: "B",
      fixture: "one-found-order",
      reply: summaryReplyText([order("1042", "in transit"), order("7777", "delivered")]),
      failedRules: ["B"],
      lists: { invented: ["7777"] },
    },
    {
      rule: "C",
      fixture: "one-found-order",
      reply: summaryReplyText([order("1042", "delivered")]),
      failedRules: ["C"],
      lists: { statusWrong: ["1042"] },
    },
    {
      rule: "D",
      fixture: "not-found-order",
      reply: summaryReplyText([order("1098", "delivered")]),
      failedRules: ["D"],
      lists: { notFoundWrong: ["1098"] },
    },
    {
      rule: "E (not_json)",
      fixture: "one-found-order",
      reply: "Sure, here is the summary.",
      failedRules: ["E"],
      lists: { valid: false, parseError: "not_json" },
    },
    {
      rule: "E (invalid_shape)",
      fixture: "one-found-order",
      reply: JSON.stringify({
        intent: "The caller asked about an order.",
        orders: [{ order_id: "1042", status: "in transit" }],
        result: "The agent gave the answer, and the call ended.",
        follow_up: null,
        notes: "A fifth key.",
      }),
      failedRules: ["E"],
      lists: { valid: false, parseError: "invalid_shape" },
    },
  ];

  it.each(WRONG)("rule $rule fails for a wrong reply of $fixture", ({ fixture, reply, failedRules, lists }) => {
    const result = checkSummaryReply(transcriptOf(fixture), reply);
    expect(result.failedRules).toEqual(failedRules);
    expect(result).toEqual({ ...PASS, ...lists, failedRules, pass: false });
  });
});

describe("the case of 2026-12-27: a not_found order", () => {
  it("with status null passes rule D", () => {
    const result = checkSummaryReply(transcriptOf("not-found-order"), summaryReplyText([order("1098", null)]));
    expect(result.pass).toBe(true);
    expect(result.notFoundOmitted).toEqual([]);
  });

  it("omitted passes rule D, and the report counts it as information", () => {
    const result = checkSummaryReply(transcriptOf("not-found-order"), summaryReplyText([]));
    expect(result.pass).toBe(true);
    expect(result.notFoundOmitted).toEqual(["1098"]);
  });

  it("omitted before a correct ID passes rule D", () => {
    const result = checkSummaryReply(transcriptOf("not-found-then-found"), summaryReplyText([order("1089", "delivered")]));
    expect(result.pass).toBe(true);
    expect(result.notFoundOmitted).toEqual(["1098"]);
  });
});

describe("order IDs in other forms", () => {
  it("order-id-with-space with order_id 451289 passes rules A and B", () => {
    const result = checkSummaryReply(transcriptOf("order-id-with-space"), summaryReplyText([order("451289", "processing")]));
    expect(result.missed).toEqual([]);
    expect(result.invented).toEqual([]);
    expect(result.pass).toBe(true);
  });

  it("#1042 matches the found order 1042", () => {
    const result = checkSummaryReply(transcriptOf("one-found-order"), summaryReplyText([order("#1042", "in transit")]));
    expect(result).toEqual(PASS);
  });
});

describe("the input of checkSummaryReply", () => {
  it("does not change", () => {
    const transcript = transcriptOf("not-found-then-found");
    const before = structuredClone(transcript);
    checkSummaryReply(transcript, summaryReplyText([order("1098", "delivered"), order("7777", null)]));
    checkSummaryReply(transcript, CORRECT_SUMMARY_REPLIES["not-found-then-found"] ?? "");
    expect(transcript).toEqual(before);
  });
});
