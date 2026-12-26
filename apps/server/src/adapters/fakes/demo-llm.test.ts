// Locked test of run 20261226-0636-keyless, subtask S2: the rule LLM adapter of the keyless demo.
import { describe, expect, it } from "vitest";
import { BASE_SYSTEM_PROMPT_V3 } from "../../pipeline/prompt.js";
import { VirtualClock } from "../../runtime/clock.js";
import { VirtualTimerScheduler } from "../../runtime/timers.js";
import { InMemoryTurnStore } from "../../runtime/turn-store.js";
import { AppToolExecutor } from "../../tools/registry.js";
import { SEEDED_ORDERS } from "../../tools/order-status.js";
import type { LlmMessage, LlmStreamEvent } from "../types.js";
import {
  DEMO_LLM_MODEL,
  DEMO_LLM_NAME,
  DEMO_REPLY_MAX_WORDS,
  DemoLlmAdapter,
  decideDemoLlm,
  type DemoLlmDecision,
} from "./demo-llm.js";
import { loadDemoScript } from "./demo-script.js";

const R1 = "Hello. I can check the status of an order. Please tell me the order number.";
const R2 =
  "Order 1042 is in transit with BlueDart. Your Wireless Headphones should arrive tomorrow by 6 PM.";
const R3 = "Order 1042 should arrive tomorrow by 6 PM.";
const R4 = "The carrier of order 1042 is BlueDart.";
const R5 = "You are welcome. Goodbye.";
const R_1089 = "Order 1089 is delivered. Delhivery delivered your USB-C Charger yesterday afternoon.";
const R_451289 = "Order 451289 is in processing. Your Mechanical Keyboard should arrive Friday.";
const NOT_FOUND_9999 = "Order 9999 was not found. Please say the order number again.";
const CANNOT_CHECK = "I could not check the order. Please try again.";
const RULE7 = "I can check the status of an order. Please tell me the order number.";
const CANCELLED_7 = "Order 7 has the status cancelled.";
const IN_TRANSIT_7 = "Order 7 has the status in transit.";
const ARRIVED_1089 = "Order 1089 arrived yesterday afternoon.";
const NO_ARRIVAL_7 = "I have no arrival time for order 7.";
const NO_CARRIER_7 = "I have no carrier for order 7.";

const ALL_REPLIES = [
  R1,
  R2,
  R3,
  R4,
  R5,
  R_1089,
  R_451289,
  NOT_FOUND_9999,
  CANNOT_CHECK,
  RULE7,
  CANCELLED_7,
  IN_TRANSIT_7,
  ARRIVED_1089,
  NO_ARRIVAL_7,
  NO_CARRIER_7,
];

const SYSTEM: LlmMessage = { role: "system", content: BASE_SYSTEM_PROMPT_V3 };
const user = (content: string): LlmMessage => ({ role: "user", content });
const assistant = (content: string): LlmMessage => ({ role: "assistant", content });
const toolCallMsg = (id: string, orderId: string): LlmMessage => ({
  role: "assistant",
  content: null,
  tool_calls: [
    { id, name: "get_order_status", argumentsJson: JSON.stringify({ order_id: orderId }) },
  ],
});
const toolMsg = (id: string, content: string | null): LlmMessage => ({
  role: "tool",
  tool_call_id: id,
  content,
});
const seeded = (id: string): string => JSON.stringify(SEEDED_ORDERS[id]);
const NOT_FOUND_JSON = JSON.stringify({
  found: false,
  order_id: "9999",
  status: "not_found",
  message: "Order 9999 was not found.",
});
const CANCELLED_JSON = JSON.stringify({
  found: true,
  order_id: "7",
  status: "cancelled",
  item: "Desk Lamp",
  carrier: "BlueDart",
});
const IN_TRANSIT_NO_ETA_JSON = JSON.stringify({
  found: true,
  order_id: "7",
  status: "in_transit",
  item: "Desk Lamp",
  carrier: "BlueDart",
});
const NO_CARRIER_JSON = JSON.stringify({
  found: true,
  order_id: "7",
  status: "processing",
  item: "Desk Lamp",
  carrier: "",
  eta: "Friday",
});

/** A finished tool turn of the history: user text, tool exchange, agent reply. */
const toolTurn = (userText: string, id: string, orderId: string, result: string, reply: string) => [
  user(userText),
  toolCallMsg(id, orderId),
  toolMsg(id, result),
  assistant(reply),
];

/** A request that follows a tool call: the user text, the tool exchange, and no reply. */
const followUp = (userText: string, orderId: string, result: string | null, history: LlmMessage[] = []) => [
  SYSTEM,
  ...history,
  user(userText),
  toolCallMsg("call-x", orderId),
  toolMsg("call-x", result),
];

const reply = (text: string): DemoLlmDecision => ({ kind: "reply", text });
const toolCall = (orderId: string): DemoLlmDecision => ({ kind: "tool_call", orderId });

const CASES: ReadonlyArray<{ readonly name: string; readonly messages: LlmMessage[]; readonly expected: DemoLlmDecision }> = [
  // Rule 1: the status reply of T.
  { name: "rule 1: 1042 in transit", messages: followUp("What is the status of order 1042?", "1042", seeded("1042")), expected: reply(R2) },
  { name: "rule 1: 1089 delivered", messages: followUp("Please tell me where order 1089 is now.", "1089", seeded("1089")), expected: reply(R_1089) },
  { name: "rule 1: 451289 processing", messages: followUp("Please tell me where order 451289 is now.", "451289", seeded("451289")), expected: reply(R_451289) },
  { name: "rule 1: found false", messages: followUp("What is the status of order 9999?", "9999", NOT_FOUND_JSON), expected: reply(NOT_FOUND_9999) },
  { name: "rule 1: tool error object", messages: followUp("What is the status of order 1042?", "1042", '{"error":"tool_timeout"}'), expected: reply(CANNOT_CHECK) },
  { name: "rule 1: content that is not JSON", messages: followUp("What is the status of order 1042?", "1042", "not json"), expected: reply(CANNOT_CHECK) },
  { name: "rule 1: content null", messages: followUp("What is the status of order 1042?", "1042", null), expected: reply(CANNOT_CHECK) },
  { name: "rule 1: JSON null", messages: followUp("What is the status of order 1042?", "1042", "null"), expected: reply(CANNOT_CHECK) },
  { name: "rule 1: a different status", messages: followUp("What is the status of order 7?", "7", CANCELLED_JSON), expected: reply(CANCELLED_7) },
  { name: "rule 1: an absent field", messages: followUp("What is the status of order 7?", "7", IN_TRANSIT_NO_ETA_JSON), expected: reply(IN_TRANSIT_7) },
  // Rule 2: an order ID in U gives a tool call with the first ID.
  { name: "rule 2: script line 2", messages: [SYSTEM, user("What is the status of order 1042?")], expected: toolCall("1042") },
  { name: "rule 2: order 1089", messages: [SYSTEM, user("Please tell me where order 1089 is now.")], expected: toolCall("1089") },
  { name: "rule 2: digit groups", messages: [SYSTEM, user("Where is order 451 289?")], expected: toolCall("451289") },
  { name: "rule 2: the first of 2 IDs", messages: [SYSTEM, user("Check order 1089 and order 1042.")], expected: toolCall("1089") },
  { name: "rule 2: a new ID after an earlier tool turn", messages: [SYSTEM, ...toolTurn("What is the status of order 1042?", "c1", "1042", seeded("1042"), R2), user("And order 1089?")], expected: toolCall("1089") },
  // Rule 3: a closing turn.
  { name: "rule 3: script line 5", messages: [SYSTEM, user("Thank you. That is all.")], expected: reply(R5) },
  { name: "rule 3: closing after a tool turn", messages: [SYSTEM, ...toolTurn("What is the status of order 1042?", "c1", "1042", seeded("1042"), R2), user("Okay, goodbye.")], expected: reply(R5) },
  // Rule 4: the arrival reply of P.
  { name: "rule 4: eta of 1042", messages: [SYSTEM, ...toolTurn("What is the status of order 1042?", "c1", "1042", seeded("1042"), R2), user("When will it arrive?")], expected: reply(R3) },
  { name: "rule 4: delivered_on of 1089", messages: [SYSTEM, ...toolTurn("Where is order 1089?", "c1", "1089", seeded("1089"), R_1089), user("When will it arrive?")], expected: reply(ARRIVED_1089) },
  { name: "rule 4: no arrival time", messages: [SYSTEM, ...toolTurn("What is the status of order 7?", "c1", "7", CANCELLED_JSON, CANCELLED_7), user("What is the ETA?")], expected: reply(NO_ARRIVAL_7) },
  { name: "rule 4: P is the newest found result", messages: [SYSTEM, ...toolTurn("Where is order 1042?", "c1", "1042", seeded("1042"), R2), ...toolTurn("Where is order 1089?", "c2", "1089", seeded("1089"), R_1089), user("When will it arrive?")], expected: reply(ARRIVED_1089) },
  { name: "rule 4: P skips a result with found false", messages: [SYSTEM, ...toolTurn("Where is order 1042?", "c1", "1042", seeded("1042"), R2), ...toolTurn("Where is order 9999?", "c2", "9999", NOT_FOUND_JSON, NOT_FOUND_9999), user("When will it arrive?")], expected: reply(R3) },
  // Rule 5: the carrier reply of P.
  { name: "rule 5: carrier of 1042", messages: [SYSTEM, ...toolTurn("What is the status of order 1042?", "c1", "1042", seeded("1042"), R2), assistant(R3), user("Which carrier has it?")], expected: reply(R4) },
  { name: "rule 5: no carrier", messages: [SYSTEM, ...toolTurn("What is the status of order 7?", "c1", "7", NO_CARRIER_JSON, "Order 7 is in processing."), user("Which courier has it?")], expected: reply(NO_CARRIER_7) },
  // Rule 6: a greeting.
  { name: "rule 6: script line 1", messages: [SYSTEM, user("Hello. I need help with an order.")], expected: reply(R1) },
  { name: "rule 6: hey", messages: [SYSTEM, user("hey there")], expected: reply(R1) },
  // Rule 7: else.
  { name: "rule 7: arrival question with no P", messages: [SYSTEM, user("When will it arrive?")], expected: reply(RULE7) },
  { name: "rule 7: carrier question with no P", messages: [SYSTEM, user("Which carrier has it?")], expected: reply(RULE7) },
  { name: "rule 7: no user message", messages: [SYSTEM], expected: reply(RULE7) },
];

function makeScheduler(): VirtualTimerScheduler {
  return new VirtualTimerScheduler(new VirtualClock());
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** Reads a stream to its end. It moves the virtual clock forward in steps of 10 ms. */
async function collect(
  stream: AsyncIterable<LlmStreamEvent>,
  scheduler: VirtualTimerScheduler,
): Promise<LlmStreamEvent[]> {
  const out: LlmStreamEvent[] = [];
  let done = false;
  const reading = (async () => {
    for await (const event of stream) {
      out.push(event);
    }
    done = true;
  })();
  for (let i = 0; i < 100 && !done; i += 1) {
    await settle();
    scheduler.advanceBy(10);
  }
  await reading;
  return out;
}

const wordsOf = (text: string): number => text.split(/\s+/).filter((w) => w.length > 0).length;

describe("decideDemoLlm", () => {
  it.each(CASES)("$name", ({ messages, expected }) => {
    expect(decideDemoLlm(messages)).toEqual(expected);
  });

  it("gives a reply and not a tool call when T exists and U has an order ID", () => {
    const decision = decideDemoLlm(followUp("What is the status of order 1042?", "1042", seeded("1042")));
    expect(decision.kind).toBe("reply");
    expect(decision).toEqual(reply(R2));
  });

  it("gives replies of 40 words or fewer with no {, } or \"", () => {
    expect(DEMO_REPLY_MAX_WORDS).toBe(40);
    const texts = [
      ...ALL_REPLIES,
      ...CASES.map((c) => c.expected).flatMap((d) => (d.kind === "reply" ? [d.text] : [])),
    ];
    for (const text of texts) {
      expect(wordsOf(text), text).toBeLessThanOrEqual(DEMO_REPLY_MAX_WORDS);
      expect(wordsOf(text), text).toBeGreaterThanOrEqual(1);
      expect(/[{}"]/.test(text), text).toBe(false);
    }
  });
});

describe("DemoLlmAdapter", () => {
  it("has the name demo-llm and the model demo-rule-v1", () => {
    const adapter = new DemoLlmAdapter({ scheduler: makeScheduler() });
    expect(DEMO_LLM_NAME).toBe("demo-llm");
    expect(DEMO_LLM_MODEL).toBe("demo-rule-v1");
    expect(adapter.name).toBe("demo-llm");
    expect(adapter.model).toBe("demo-rule-v1");
  });

  it("walks the 5 script lines with the real tool executor and the history of the turn store", async () => {
    const scheduler = makeScheduler();
    const adapter = new DemoLlmAdapter({ scheduler });
    const executor = new AppToolExecutor();
    const store = new InMemoryTurnStore();
    const lines = loadDemoScript().lines;
    expect(lines).toHaveLength(5);
    const replies: string[] = [];
    const toolCalls: LlmStreamEvent[] = [];

    for (let index = 0; index < lines.length; index += 1) {
      const turnId = index + 1;
      const line = lines[index]!;
      const history = store.getLlmHistory();
      if (turnId >= 3) {
        expect(history).toContainEqual(toolCallMsg("demo-call-1", "1042"));
        expect(history).toContainEqual(toolMsg("demo-call-1", seeded("1042")));
      }
      store.upsertUserTurn(turnId, line, turnId * 1000);
      const request: LlmMessage[] = [SYSTEM, ...history, user(line)];
      const first = await collect(adapter.stream(request, executor.definitions, new AbortController().signal), scheduler);
      let replyText: string;
      const calls = first.filter((e) => e.type === "tool_call");
      if (calls.length > 0) {
        expect(first.at(-1)).toEqual({ type: "done", finishReason: "tool_calls" });
        expect(first.filter((e) => e.type === "token")).toEqual([]);
        toolCalls.push(...calls);
        const call = calls[0]!;
        if (call.type !== "tool_call") throw new Error("not a tool call");
        const result = await executor.execute(call.name, call.argumentsJson, {
          sessionId: "s-demo-walk",
          timezone: "UTC",
          signal: new AbortController().signal,
        });
        const resultJson = JSON.stringify(result);
        store.enqueueToolCall({
          turnId,
          callId: call.id,
          name: call.name,
          argsJson: call.argumentsJson,
          resultJson,
          ok: true,
          durationMs: 1,
          createdAt: turnId * 1000,
        });
        const second = await collect(
          adapter.stream(
            [
              ...request,
              {
                role: "assistant",
                content: null,
                tool_calls: [{ id: call.id, name: call.name, argumentsJson: call.argumentsJson }],
              },
              toolMsg(call.id, resultJson),
            ],
            executor.definitions,
            new AbortController().signal,
          ),
          scheduler,
        );
        expect(second.filter((e) => e.type === "tool_call")).toEqual([]);
        replyText = second.flatMap((e) => (e.type === "token" ? [e.text] : [])).join("");
      } else {
        expect(first.at(-1)).toEqual({ type: "done", finishReason: "stop" });
        replyText = first.flatMap((e) => (e.type === "token" ? [e.text] : [])).join("");
      }
      replies.push(replyText);
      store.commitAgentTurn({
        turnId,
        text: replyText,
        spokenText: replyText,
        ackText: "",
        replyText,
        playedMs: 1000,
        interrupted: false,
        heardEstimated: false,
        createdAt: turnId * 1000 + 500,
      });
    }

    expect(replies).toEqual([R1, R2, R3, R4, R5]);
    expect(toolCalls).toEqual([
      {
        type: "tool_call",
        id: "demo-call-1",
        name: "get_order_status",
        argumentsJson: '{"order_id":"1042"}',
      },
    ]);
    for (const text of replies) {
      expect(wordsOf(text)).toBeLessThanOrEqual(40);
      expect(/[{}"]/.test(text)).toBe(false);
    }
    expect(scheduler.liveCount).toBe(0);
  });

  it("gives a reply stream of exactly one token event and one done event", async () => {
    const scheduler = makeScheduler();
    const adapter = new DemoLlmAdapter({ scheduler });
    const events = await collect(adapter.stream([SYSTEM, user("Hello.")], [], new AbortController().signal), scheduler);
    expect(events).toStrictEqual([
      { type: "token", text: R1 },
      { type: "done", finishReason: "stop" },
    ]);
  });

  it("numbers the tool calls of one adapter demo-call-1 and demo-call-2", async () => {
    const scheduler = makeScheduler();
    const adapter = new DemoLlmAdapter({ scheduler });
    const a = await collect(adapter.stream([SYSTEM, user("Where is order 1042?")], [], new AbortController().signal), scheduler);
    const b = await collect(adapter.stream([SYSTEM, user("Where is order 1089?")], [], new AbortController().signal), scheduler);
    expect(a).toStrictEqual([
      { type: "tool_call", id: "demo-call-1", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' },
      { type: "done", finishReason: "tool_calls" },
    ]);
    expect(b).toStrictEqual([
      { type: "tool_call", id: "demo-call-2", name: "get_order_status", argumentsJson: '{"order_id":"1089"}' },
      { type: "done", finishReason: "tool_calls" },
    ]);
  });

  it("gives no event before latencyMs (default 20) is complete", async () => {
    const scheduler = makeScheduler();
    const adapter = new DemoLlmAdapter({ scheduler });
    const iterator = adapter.stream([SYSTEM, user("Hello.")], [], new AbortController().signal)[Symbol.asyncIterator]();
    const next = iterator.next();
    let settled = false;
    void next.then(() => {
      settled = true;
    });
    await settle();
    scheduler.advanceBy(19);
    await settle();
    expect(settled).toBe(false);
    scheduler.advanceBy(1);
    await expect(next).resolves.toStrictEqual({ value: { type: "token", text: R1 }, done: false });
  });

  it.each([
    ["a reply", "Hello."],
    ["a tool call", "What is the status of order 1042?"],
  ])("gives only done abort for %s when the signal is aborted before the call", async (_name, text) => {
    const scheduler = makeScheduler();
    const adapter = new DemoLlmAdapter({ scheduler });
    const ac = new AbortController();
    ac.abort();
    const events = await collect(adapter.stream([SYSTEM, user(text)], [], ac.signal), scheduler);
    expect(events).toStrictEqual([{ type: "done", finishReason: "abort" }]);
    expect(scheduler.liveCount).toBe(0);
  });

  it.each([
    ["a reply", "Hello."],
    ["a tool call", "What is the status of order 1042?"],
  ])("stops %s promptly when the signal is aborted in the wait", async (_name, text) => {
    const scheduler = makeScheduler();
    const adapter = new DemoLlmAdapter({ scheduler });
    const ac = new AbortController();
    const iterator = adapter.stream([SYSTEM, user(text)], [], ac.signal)[Symbol.asyncIterator]();
    const next = iterator.next();
    await settle();
    scheduler.advanceBy(5);
    ac.abort();
    // No advance of the clock after the abort: the stream must stop on the abort alone.
    await expect(next).resolves.toStrictEqual({ value: { type: "done", finishReason: "abort" }, done: false });
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
    expect(scheduler.liveCount).toBe(0);
    scheduler.advanceBy(1_000);
    expect(scheduler.liveCount).toBe(0);
  });
});
