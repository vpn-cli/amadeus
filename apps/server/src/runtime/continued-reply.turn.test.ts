import { describe, expect, it } from "vitest";
import { AppToolExecutor } from "../tools/registry.js";
import {
  scriptedReply,
  scriptedToolCall,
  startScriptedCall,
  type ScriptedCall,
} from "./__test__/scripted-call.js";

// G37: a false interruption in the session runtime, with the fake adapters. The STT gives an empty
// final for the sound that stopped the reply. No key and no network.

const REPLY = "Your order 451289 has shipped. It should arrive tomorrow by 6 PM.";

/** The ack clip has 746 ms, so the interruption comes in the first sentence of the reply. */
async function falseInterruption(): Promise<ScriptedCall> {
  const call = await startScriptedCall({
    users: ["Where is order 451289?", "", "Thanks a lot."],
    llms: [
      [
        scriptedToolCall("get_order_status", "c1", { order_id: "451289" }),
        scriptedReply(REPLY),
        scriptedReply("You are welcome."),
      ],
    ],
    toolExecutor: new AppToolExecutor(),
  });
  await call.speak();
  await call.listen({ interruptAtMs: 850 });
  await call.speak();
  await call.listen();
  return call;
}

const agentTurns = (call: ScriptedCall) =>
  call.turnStore.turns.filter((turn) => turn.role === "agent");

describe("continuation of a reply in SessionRuntime (G37)", () => {
  it("says the rest with no LLM request, and the next request has one full reply", async () => {
    const call = await falseInterruption();
    const [heard, rest] = agentTurns(call);
    expect(heard).toMatchObject({ text: "Your order 451289...", interrupted: true });
    // The caller did not hear the first sentence in full, so the rest starts with it. It has the
    // spoken form of the order number.
    expect(rest).toMatchObject({
      text: REPLY,
      spokenText: "Your order 4 5 1, 2 8 9 has shipped. It should arrive tomorrow by 6 PM.",
      interrupted: false,
    });
    expect(call.llms[0]!.recordedCalls).toHaveLength(2);

    await call.speak();
    await call.listen();
    call.runtime.close();
    const messages = call.llms[0]!.recordedCalls[2]!.messages;
    expect(
      messages.flatMap((m) => (m.role === "assistant" && m.content !== null ? [m.content] : [])),
    ).toEqual([REPLY]);
    expect(messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual([
      "Where is order 451289?",
      "Thanks a lot.",
    ]);
    expect(call.turnStore.metrics.map((row) => [row.outcome, row.total_ms === null])).toEqual([
      ["interrupted", false],
      ["ok", true],
      ["ok", false],
    ]);
    expect(call.turnStore.errors).toEqual([]);
    expect(call.liveTimers()).toBe(0);
  });

  it("says the rest when the server VAD finds no speech after the interruption", async () => {
    const call = await startScriptedCall({
      users: ["Where is order 451289?"],
      llms: [
        [
          scriptedToolCall("get_order_status", "c1", { order_id: "451289" }),
          scriptedReply(REPLY),
        ],
      ],
      toolExecutor: new AppToolExecutor(),
    });
    await call.speak();
    await call.listen({ interruptAtMs: 850 });
    // The caller says nothing. Only the continue_reply timer can start the next agent audio.
    await call.listen();
    call.runtime.close();
    expect(agentTurns(call)).toMatchObject([
      { text: "Your order 451289...", interrupted: true },
      { text: REPLY, interrupted: false },
    ]);
    expect(call.logs.filter((entry) => entry.msg === "reply_continued")).toHaveLength(1);
    expect(call.llms[0]!.recordedCalls).toHaveLength(2);
    expect(call.liveTimers()).toBe(0);
  });
});
