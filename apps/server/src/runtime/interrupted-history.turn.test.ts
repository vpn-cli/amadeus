import { describe, expect, it } from "vitest";
import type { ScriptedLlmResponse } from "../adapters/fakes/fake-llm.js";
import type { LlmMessage } from "../adapters/types.js";
import { isCutReply } from "../pipeline/cut-reply.js";
import { interruptedReplyNote } from "../pipeline/heard-history.js";
import { AppToolExecutor } from "../tools/registry.js";
import {
  scriptedReply,
  scriptedToolCall,
  startScriptedCall,
  type ScriptedCall,
} from "./__test__/scripted-call.js";
import { AGENT_ERROR_CLIP_TEXT } from "./fallback-clip.js";

// G35: the LLM history after interrupted replies, in the session runtime. The texts are T4 to T7 of
// the live call of 2026-12-28 (session 43e31948). No key and no network.

const ORDER_REPLY =
  "Good news! Your order 1042 is in transit with BlueDart and should arrive tomorrow by 6 PM.";
const ARRIVAL_REPLY = "It should arrive tomorrow by 6 PM.";
/** The text that the caller heard of ARRIVAL_REPLY before each interrupt. */
const ARRIVAL_HEARD = "It should arrive...";
/** The G35 note that the LLM gets in place of ARRIVAL_HEARD. */
const ARRIVAL_NOTE = interruptedReplyNote("It should arrive");
const USERS = ["1042.", "When will it arrive?", "Mhmm.", "Which courier has it?"];

/** The assistant text messages of one request. A `tool_calls` message has no text. */
function assistantTexts(messages: readonly LlmMessage[]): string[] {
  return messages.flatMap((message) =>
    message.role === "assistant" && typeof message.content === "string" ? [message.content] : [],
  );
}

function agentTurns(call: ScriptedCall): string[] {
  return call.turnStore.turns.filter((turn) => turn.role === "agent").map((turn) => turn.text);
}

function cutLogs(call: ScriptedCall): unknown[][] {
  return call.logs
    .filter((entry) => entry.msg === "llm_cut_reply")
    .map((entry) => [entry.obj.turnId, entry.obj.action, entry.obj.textTail]);
}

/** T4 to T7 of the live call. The caller interrupted the replies of T5 and T6. */
async function replayLiveCall(replies: readonly ScriptedLlmResponse[]): Promise<ScriptedCall> {
  const call = await startScriptedCall({
    users: USERS,
    llms: [
      [
        scriptedToolCall("get_order_status", "c1", { order_id: "1042" }),
        scriptedReply(ORDER_REPLY),
        scriptedReply(ARRIVAL_REPLY),
        ...replies,
      ],
    ],
    toolExecutor: new AppToolExecutor(),
    contextPlacement: "before_user",
    agentErrorClip: new Uint8Array(4800),
  });
  for (const interruptAtMs of [undefined, 80, 80, undefined]) {
    await call.speak();
    await call.listen(interruptAtMs === undefined ? {} : { interruptAtMs });
  }
  call.runtime.close();
  return call;
}

describe("LLM history after interrupted replies in SessionRuntime (G35)", () => {
  it("sends no cut assistant message after 2 interrupted replies (live call 43e31948)", async () => {
    const call = await replayLiveCall([scriptedReply(ARRIVAL_REPLY), scriptedReply("It's with BlueDart.")]);

    // The stored turns hold the text that the caller heard, with `...` at the cut.
    expect(agentTurns(call)).toEqual([ORDER_REPLY, ARRIVAL_HEARD, ARRIVAL_HEARD, "It's with BlueDart."]);

    const requests = call.llms[0]!.recordedCalls;
    expect(requests).toHaveLength(5);
    const lastRequest = requests[4]!.messages;
    // Each of the 2 interrupted replies gives a system note, and no assistant message.
    expect(lastRequest.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "assistant",
      "user",
      "system",
      "user",
      "system",
      "system",
      "user",
    ]);
    expect(lastRequest[6]).toEqual({ role: "system", content: ARRIVAL_NOTE });
    expect(lastRequest[8]).toEqual({ role: "system", content: ARRIVAL_NOTE });
    expect(
      lastRequest.flatMap((message) => (message.role === "user" ? [message.content] : [])),
    ).toEqual(USERS);
    expect(assistantTexts(lastRequest)).toEqual([ORDER_REPLY]);
    // No request of the call holds an assistant text that G34 calls cut.
    for (const request of requests) {
      expect(assistantTexts(request.messages).filter((text) => isCutReply(text))).toEqual([]);
      expect(request.messages.some((message) => (message.content ?? "").includes("..."))).toBe(false);
    }
    expect(cutLogs(call)).toEqual([]);
    expect(call.turnStore.metrics.map((row) => row.outcome)).toEqual(["ok", "interrupted", "interrupted", "ok"]);
    expect(call.turnStore.errors).toEqual([]);
    expect(call.liveTimers()).toBe(0);
  });

  it("does not change G34: the cut replies of the live call still give 1 retry, then the agent error clip", async () => {
    // The 3 cut replies of the live call: `Tomorrow by`, then `BlueDart has` and `BlueDart`.
    const call = await replayLiveCall([
      scriptedReply("Tomorrow by"),
      scriptedReply(ARRIVAL_REPLY),
      scriptedReply("BlueDart has"),
      scriptedReply("BlueDart"),
    ]);

    expect(call.llms[0]!.recordedCalls).toHaveLength(7);
    expect(agentTurns(call)).toEqual([ORDER_REPLY, ARRIVAL_HEARD, ARRIVAL_HEARD, AGENT_ERROR_CLIP_TEXT]);
    expect(cutLogs(call)).toEqual([
      [3, "retry", "Tomorrow by"],
      [4, "retry", "BlueDart has"],
      [4, "fallback", "BlueDart"],
    ]);
    expect(call.turnStore.metrics.map((row) => row.outcome)).toEqual([
      "ok",
      "interrupted",
      "interrupted",
      "fallback",
    ]);
    expect(call.turnStore.errors).toEqual([]);
    expect(call.liveTimers()).toBe(0);
  });
});

describe("spoken-confirmation guard after an interrupted question (G35)", () => {
  const QUESTION = "Say yes to cancel order 451289, and I will do it.";

  /** The caller says "Yes." after `interruptAtMs` of the audio of the question turn. */
  async function interruptQuestion(interruptAtMs: number): Promise<ScriptedCall> {
    const call = await startScriptedCall({
      users: ["Cancel order 451289.", "Yes."],
      llms: [
        [
          scriptedToolCall("cancel_order", "c1", { order_id: "451289" }),
          scriptedReply(QUESTION),
          scriptedToolCall("cancel_order", "c2", { order_id: "451289" }),
          scriptedReply("Done. Order 451289 is cancelled."),
        ],
      ],
      toolExecutor: new AppToolExecutor({ actionTool: true }),
    });
    await call.speak();
    await call.listen({ interruptAtMs });
    await call.speak();
    await call.listen();
    call.runtime.close();
    return call;
  }

  function toolResults(call: ScriptedCall): unknown[][] {
    return call.turnStore.toolCalls.map((row) => {
      const result = JSON.parse(row.resultJson) as { status: string; reason?: string };
      return [result.status, result.reason];
    });
  }

  it("reads the heard text of the question, which the LLM gets as a note", async () => {
    const call = await interruptQuestion(880);

    expect(agentTurns(call)[0]).toBe("Say yes to cancel order 451289, and I...");
    // The request of the next turn has the heard words of the question in a system note, and no
    // assistant text. Thus the model sees the question that the caller answered.
    const nextRequest = call.llms[0]!.recordedCalls[2]!.messages;
    expect(assistantTexts(nextRequest)).toEqual([]);
    expect(nextRequest).toContainEqual({
      role: "system",
      content: interruptedReplyNote("Say yes to cancel order 451289, and I"),
    });
    // The caller heard "yes", "cancel" and the order number, so the guard permits the cancel.
    expect(toolResults(call)).toEqual([
      ["confirmation_required", "no_question"],
      ["cancelled", undefined],
    ]);
  });

  it("refuses the cancel when the caller did not hear the order number of the question", async () => {
    const call = await interruptQuestion(850);

    expect(agentTurns(call)[0]).toBe("Say yes to cancel order...");
    const nextRequest = call.llms[0]!.recordedCalls[2]!.messages;
    expect(assistantTexts(nextRequest)).toEqual([]);
    expect(nextRequest).toContainEqual({
      role: "system",
      content: interruptedReplyNote("Say yes to cancel order"),
    });
    // The reason shows that the guard got the heard text: with no text, the reason is no_question.
    expect(toolResults(call)).toEqual([
      ["confirmation_required", "no_question"],
      ["confirmation_required", "order_id_not_in_question"],
    ]);
  });
});
