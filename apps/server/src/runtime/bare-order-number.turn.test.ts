import { describe, expect, it } from "vitest";
import { AppToolExecutor } from "../tools/registry.js";
import {
  scriptedReply,
  scriptedToolCall,
  startScriptedCall,
  systemTextOf,
} from "./__test__/scripted-call.js";

// G33: turns that are only an order number, in the session runtime. No key and no network.

const status = (orderId: string, callId: string) =>
  scriptedToolCall("get_order_status", callId, { order_id: orderId });
const cancel = (orderId: string, callId: string) =>
  scriptedToolCall("cancel_order", callId, { order_id: orderId });

describe("bare order number turns in SessionRuntime (G33)", () => {
  it("replays T1 to T6 of the live call of 2026-12-28 (session f18f2934)", async () => {
    const call = await startScriptedCall({
      users: [
        "What's the status of order 1042?",
        "Can you check my order?",
        "45101289.",
        "451289.",
        "451289.",
      ],
      llms: [
        [
          status("1042", "t1"),
          scriptedReply("Good news! Order 1042 is in transit with BlueDart."),
          status("1042", "t3"),
          scriptedReply("Order 1042 is still in transit and should arrive tomorrow by 6 PM."),
          status("45101289", "t4"),
          scriptedReply("I can't find order 45101289. Could you check the number?"),
          status("451289", "t5"),
          scriptedReply("Order 451289 is processing and should arrive Friday."),
          status("451289", "t6"),
          scriptedReply("Order 451289 is still processing."),
        ],
      ],
      toolExecutor: new AppToolExecutor({ actionTool: true }),
      contextPlacement: "before_user",
    });

    // In the live call, the caller interrupted the replies of T3 and T4.
    const interruptAtMs = [undefined, 400, 400, undefined, undefined];
    for (const at of interruptAtMs) {
      await call.speak();
      await call.listen(at === undefined ? {} : { interruptAtMs: at });
    }
    call.runtime.close();

    const requests = call.llms[0]!.recordedCalls;
    expect(requests).toHaveLength(10);
    const firstRequests = requests.filter((_request, index) => index % 2 === 0);
    expect(
      firstRequests.map((request) => ({
        user: request.messages[request.messages.length - 1]!.content,
        toolChoice: request.toolChoice,
        orderLine: systemTextOf(request.messages)
          .split("\n")
          .find((line) => line.startsWith("Order numbers mentioned")),
      })),
    ).toEqual([
      {
        user: "What's the status of order 1042?",
        toolChoice: "required",
        orderLine: "Order numbers mentioned in this call: 1042.",
      },
      {
        user: "Can you check my order?",
        toolChoice: "required",
        orderLine: "Order numbers mentioned in this call: 1042.",
      },
      {
        user: "45101289.",
        toolChoice: "required",
        orderLine: "Order numbers mentioned in this call: 1042, 45101289.",
      },
      {
        user: "451289.",
        toolChoice: "required",
        orderLine: "Order numbers mentioned in this call: 1042, 45101289, 451289.",
      },
      {
        user: "451289.",
        toolChoice: "required",
        orderLine: "Order numbers mentioned in this call: 1042, 45101289, 451289.",
      },
    ]);
    expect(
      call.turnStore.toolCalls.map((row) => (JSON.parse(row.resultJson) as { status: string }).status),
    ).toEqual(["in_transit", "in_transit", "not_found", "processing", "processing"]);
    expect(call.turnStore.errors).toEqual([]);
    expect(call.liveTimers()).toBe(0);
  });

  it("permits cancel_order when the number answers which order to cancel", async () => {
    const executor = new AppToolExecutor({ actionTool: true });
    const call = await startScriptedCall({
      users: ["I want to cancel something.", "451289.", "Yes, 451289."],
      llms: [
        [
          scriptedReply("Which order do you want to cancel?"),
          cancel("451289", "c1"),
          scriptedReply("You want to cancel order 451289. Say yes to confirm."),
          cancel("451289", "c2"),
          scriptedReply("Done. Order 451289 is cancelled."),
        ],
      ],
      toolExecutor: executor,
    });
    for (let turn = 0; turn < 3; turn += 1) {
      await call.speak();
      await call.listen();
    }
    call.runtime.close();

    const requests = call.llms[0]!.recordedCalls;
    expect(requests).toHaveLength(5);
    // "required" names no tool, so the model can select each tool of the request.
    for (const index of [1, 3]) {
      expect(requests[index]!.toolChoice).toBe("required");
      expect(requests[index]!.tools.map((tool) => tool.name)).toContain("cancel_order");
      expect(systemTextOf(requests[index]!.messages)).toContain(
        "Order numbers mentioned in this call: 451289.",
      );
    }
    // The number alone is not a yes: the guard asks for the confirmation first.
    expect(
      call.turnStore.toolCalls.map((row) => {
        const result = JSON.parse(row.resultJson) as { status: string; reason?: string };
        return [row.name, result.status, result.reason];
      }),
    ).toEqual([
      ["cancel_order", "confirmation_required", "no_question"],
      ["cancel_order", "cancelled", undefined],
    ]);
    expect(call.turnStore.errors).toEqual([]);
    expect(call.liveTimers()).toBe(0);
  });
});
