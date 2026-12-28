import { describe, expect, it } from "vitest";
import type { LlmMessage } from "../adapters/types.js";
import { isCutReply } from "../pipeline/cut-reply.js";
import { AppToolExecutor } from "../tools/registry.js";
import {
  scriptedReply,
  scriptedToolCall,
  startScriptedCall,
  type ScriptedCall,
} from "./__test__/scripted-call.js";
import { AGENT_ERROR_CLIP_TEXT } from "./fallback-clip.js";

// The LLM history after interrupted replies, in the session runtime. The texts are T4 to T7 of the
// live call of 2026-12-28 (session 43e31948). No key and no network.

const ORDER_REPLY =
  "Good news! Your order 1042 is in transit with BlueDart and should arrive tomorrow by 6 PM.";
const ARRIVAL_REPLY = "It should arrive tomorrow by 6 PM.";
/** The text that the caller heard of ARRIVAL_REPLY before each interrupt. */
const ARRIVAL_HEARD = "It should arrive...";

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

describe("LLM history after interrupted replies in SessionRuntime", () => {
  it("replays T4 to T7 of the live call of 2026-12-28 (session 43e31948)", async () => {
    const call = await startScriptedCall({
      users: ["1042.", "When will it arrive?", "Mhmm.", "Which courier has it?"],
      llms: [
        [
          scriptedToolCall("get_order_status", "c1", { order_id: "1042" }),
          scriptedReply(ORDER_REPLY),
          scriptedReply(ARRIVAL_REPLY),
          // The 3 cut replies of the live call: `Tomorrow by`, then `BlueDart has` and `BlueDart`.
          scriptedReply("Tomorrow by"),
          scriptedReply(ARRIVAL_REPLY),
          scriptedReply("BlueDart has"),
          scriptedReply("BlueDart"),
        ],
      ],
      toolExecutor: new AppToolExecutor(),
      contextPlacement: "before_user",
      agentErrorClip: new Uint8Array(4800),
    });

    // In the live call, the caller interrupted the replies of T5 and T6.
    for (const interruptAtMs of [undefined, 80, 80, undefined]) {
      await call.speak();
      await call.listen(interruptAtMs === undefined ? {} : { interruptAtMs });
    }
    call.runtime.close();

    // The stored turns hold the text that the caller heard, with `...` at the cut.
    expect(agentTurns(call)).toEqual([ORDER_REPLY, ARRIVAL_HEARD, ARRIVAL_HEARD, AGENT_ERROR_CLIP_TEXT]);

    const requests = call.llms[0]!.recordedCalls;
    expect(requests).toHaveLength(7);
    const lastRequest = requests[6]!.messages;
    expect(lastRequest.at(-1)).toEqual({ role: "user", content: "Which courier has it?" });
    // The 2 interrupted replies are in the request of T7 as assistant messages that are cut.
    expect(assistantTexts(lastRequest)).toEqual([ORDER_REPLY, ARRIVAL_HEARD, ARRIVAL_HEARD]);
    expect(assistantTexts(lastRequest).filter((text) => isCutReply(text))).toEqual([
      ARRIVAL_HEARD,
      ARRIVAL_HEARD,
    ]);

    // G34: T6 sends the request again one time. T7 gets 2 cut replies, so the agent error clip plays.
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
