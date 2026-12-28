import { describe, expect, it } from "vitest";
import type { ScriptedLlmResponse } from "../adapters/fakes/fake-llm.js";
import { AdapterError } from "../adapters/types.js";
import { AppToolExecutor } from "../tools/registry.js";
import {
  scriptedReply,
  scriptedToolCall,
  startScriptedCall,
  type ScriptedCall,
} from "./__test__/scripted-call.js";
import { AGENT_ERROR_CLIP_TEXT } from "./fallback-clip.js";

// G34: a reply that stops in the middle of a sentence. The cut texts are T5 and T6 of the live call
// of 2026-12-28 (session f18f2934). No key and no network.

const CUT = "That's not an order number from";
const CUT_AGAIN = "That's";
const GOOD = "Sorry, I can't find that. Which order do you mean?";

const start = (
  llms: readonly (readonly ScriptedLlmResponse[])[],
  users: readonly string[] = ["Oh, yes."],
): Promise<ScriptedCall> =>
  startScriptedCall({
    users,
    llms,
    toolExecutor: new AppToolExecutor(),
    agentErrorClip: new Uint8Array(4800),
  });

/** The full text that the agent said, one entry for each turn. */
function agentTexts(call: ScriptedCall): string[] {
  return call.turnStore.turns.filter((turn) => turn.role === "agent").map((turn) => turn.text);
}

function sentTexts(call: ScriptedCall): string[] {
  return call.events.flatMap((event) => (event.type === "agent_text" ? [event.text] : []));
}

function audioStarts(call: ScriptedCall): string[] {
  return call.events.flatMap((event) => (event.type === "audio_start" ? [event.kind] : []));
}

function cutLogs(call: ScriptedCall): Readonly<Record<string, unknown>>[] {
  return call.logs.filter((entry) => entry.msg === "llm_cut_reply").map((entry) => entry.obj);
}

function llmRequests(call: ScriptedCall): number {
  return call.turnStore.usage
    .filter((row) => row.stage === "llm")
    .reduce((sum, row) => sum + row.llmRequests, 0);
}

describe("cut reply retry in SessionRuntime (G34)", () => {
  it("sends the same request again one time and says only the second reply", async () => {
    const call = await start([[scriptedReply(CUT), scriptedReply(GOOD)]]);
    await call.speak();
    await call.listen();
    call.runtime.close();

    const [first, second, ...more] = call.llms[0]!.recordedCalls;
    expect(more).toEqual([]);
    expect(second!.messages).toEqual(first!.messages);
    expect(second!.toolChoice).toBe(first!.toolChoice);
    expect(sentTexts(call).join(" ")).toBe(GOOD);
    expect(audioStarts(call)).toEqual(["reply"]);
    expect(agentTexts(call)).toEqual([GOOD]);
    expect(llmRequests(call)).toBe(2);
    expect(cutLogs(call)).toEqual([
      {
        event: "llm_cut_reply",
        turnId: 1,
        reqGen: 1,
        model: "fake-model-0",
        action: "retry",
        finishReason: "stop",
        completionTokens: 10,
        textChars: CUT.length,
        textTail: CUT,
        afterInterruptedReply: false,
      },
    ]);
    expect(call.liveTimers()).toBe(0);
  });

  it("logs only the last 80 characters of a long cut reply", async () => {
    const long = `The address is ${"a very long street name, ".repeat(6)}and the door code is`;
    const call = await start([[scriptedReply(long), scriptedReply(GOOD)]]);
    await call.speak();
    await call.listen();
    call.runtime.close();

    expect(cutLogs(call)).toMatchObject([{ textChars: long.length, textTail: long.slice(-80) }]);
    expect(JSON.stringify(cutLogs(call))).not.toContain("The address is");
  });

  it("logs if the call has an interrupted reply before the request, with no more text", async () => {
    const call = await start(
      [
        [
          scriptedReply(CUT),
          scriptedReply(GOOD),
          scriptedReply(CUT),
          scriptedReply(CUT_AGAIN),
          scriptedReply(GOOD),
          scriptedReply(CUT),
          scriptedReply(GOOD),
        ],
      ],
      ["Oh, yes.", "Which courier has it?", "Hello?", "The first one."],
    );
    // The caller interrupts only the reply of turn 1. The reply of turn 3 plays to its end.
    for (const interruptAtMs of [80, undefined, undefined, undefined]) {
      await call.speak();
      await call.listen(interruptAtMs === undefined ? {} : { interruptAtMs });
    }
    call.runtime.close();

    expect(call.turnStore.metrics.map((row) => row.outcome)).toEqual(["interrupted", "fallback", "ok", "ok"]);
    const logs = cutLogs(call);
    expect(logs.map((log) => [log.action, log.textTail, log.afterInterruptedReply])).toEqual([
      ["retry", CUT, false],
      ["retry", CUT, true],
      ["fallback", CUT_AGAIN, true],
      ["retry", CUT, true],
    ]);
    // Each log has the same fields, and the only text is the end of the cut reply.
    const heard = call.turnStore.turns.find((turn) => turn.interrupted)!.text;
    expect(heard).not.toBe("");
    for (const log of logs) {
      expect(Object.keys(log)).toEqual(Object.keys(logs[0]!));
      expect(JSON.stringify(log)).not.toContain(heard);
      expect(JSON.stringify(log)).not.toContain("courier");
    }
    expect(call.liveTimers()).toBe(0);
  });

  it("plays the agent error clip when the second reply is also cut, with no third request", async () => {
    const call = await start([[scriptedReply(CUT), scriptedReply(CUT_AGAIN), scriptedReply(GOOD)]]);
    await call.speak();
    await call.listen();
    call.runtime.close();

    expect(call.llms[0]!.recordedCalls).toHaveLength(2);
    expect(sentTexts(call)).toEqual([]);
    expect(audioStarts(call)).toEqual(["clip"]);
    expect(agentTexts(call)).toEqual([AGENT_ERROR_CLIP_TEXT]);
    expect(cutLogs(call).map((log) => [log.action, log.textTail])).toEqual([
      ["retry", CUT],
      ["fallback", CUT_AGAIN],
    ]);
    expect(call.logs.filter((entry) => entry.msg === "llm_empty")).toHaveLength(1);
    expect(call.liveTimers()).toBe(0);
  });

  it("stops the retry when the user speaks again", async () => {
    const call = await start(
      [[scriptedReply(CUT), scriptedReply(CUT_AGAIN, 1900), scriptedReply(GOOD)]],
      ["Oh, yes.", "Order please."],
    );
    await call.speak();
    await call.waitFor(() => call.llms[0]!.recordedCalls.length === 2);
    expect(call.runtime.state.state).toBe("THINKING");

    await call.speak();
    await call.listen();
    call.runtime.close();

    const requests = call.llms[0]!.recordedCalls;
    expect(requests).toHaveLength(3);
    expect(requests[2]!.messages.at(-1)!.content).toBe("Oh, yes. Order please.");
    expect(sentTexts(call).join(" ")).toBe(GOOD);
    expect(audioStarts(call)).toEqual(["reply"]);
    // The aborted retry gave no result, so it has no second log line.
    expect(cutLogs(call).map((log) => log.action)).toEqual(["retry"]);
    expect(call.liveTimers()).toBe(0);
  });

  it("does not start the first-token timer again for the retry", async () => {
    // 1500 ms and 1000 ms are together more than llm_first_token (2000 ms), but each one is less.
    const call = await start([[scriptedReply(CUT, 1500), scriptedReply(CUT_AGAIN, 1000)], [scriptedReply(GOOD)]]);
    await call.speak();
    await call.listen();
    call.runtime.close();

    expect(call.llms.map((llm) => llm.recordedCalls.length)).toEqual([2, 1]);
    expect(call.turnStore.errors.map((row) => row.code)).toEqual(["llm_timeout"]);
    expect(agentTexts(call)).toEqual([GOOD]);
    expect(audioStarts(call)).toEqual(["reply"]);
    expect(cutLogs(call).map((log) => log.action)).toEqual(["retry"]);
    expect(call.liveTimers()).toBe(0);
  });

  it("stops the retry when the call ends", async () => {
    const call = await start([[scriptedReply(CUT), scriptedReply(GOOD, 1500)]]);
    await call.speak();
    await call.waitFor(() => call.llms[0]!.recordedCalls.length === 2);
    call.runtime.handleEndCall();
    await call.waitFor(() => call.runtime.isClosed);

    expect(call.llms[0]!.recordedCalls).toHaveLength(2);
    expect(sentTexts(call)).toEqual([]);
    expect(audioStarts(call)).toEqual([]);
    expect(call.liveTimers()).toBe(0);
  });

  it("says a complete short reply with no punctuation at once, with no retry", async () => {
    const call = await start([[scriptedReply("Sure"), scriptedReply(GOOD)]]);
    await call.speak();
    await call.listen();
    call.runtime.close();

    expect(call.llms[0]!.recordedCalls).toHaveLength(1);
    expect(agentTexts(call)).toEqual(["Sure"]);
    expect(cutLogs(call)).toEqual([]);
  });

  it("does not send the request again when a sentence of the reply went to the TTS", async () => {
    const tokens = ["Order", " 1042", " is", " on", " its", " way", ".", " It", " should"];
    const call = await start([[{ kind: "reply", text: "", tokens, latencyMs: 5 }, scriptedReply(GOOD)]]);
    await call.speak();
    await call.listen();
    call.runtime.close();

    expect(call.llms[0]!.recordedCalls).toHaveLength(1);
    expect(agentTexts(call)).toEqual(["Order 1042 is on its way. It should"]);
    expect(audioStarts(call)).toEqual(["reply"]);
    expect(cutLogs(call)).toEqual([]);
  });

  it("sends the follow-up request again with the tool result, and does not run the tool again", async () => {
    const call = await start(
      [
        [
          scriptedToolCall("get_order_status", "c1", { order_id: "451289" }),
          scriptedReply("Order 451289 is"),
          scriptedReply("Order 451289 is processing."),
        ],
      ],
      ["451289."],
    );
    await call.speak();
    await call.listen();
    call.runtime.close();

    const requests = call.llms[0]!.recordedCalls;
    expect(requests).toHaveLength(3);
    expect(requests[2]!.messages).toEqual(requests[1]!.messages);
    expect(requests[2]!.messages.at(-1)!.role).toBe("tool");
    expect(call.turnStore.toolCalls).toHaveLength(1);
    expect(agentTexts(call)).toEqual(["Order 451289 is processing."]);
    expect(audioStarts(call)).toEqual(["ack", "reply"]);
  });

  it("runs the tool when the second response is a tool call", async () => {
    const call = await start(
      [
        [
          scriptedReply(CUT),
          scriptedToolCall("get_order_status", "c1", { order_id: "451289" }),
          scriptedReply("Order 451289 is processing."),
        ],
      ],
      ["451289."],
    );
    await call.speak();
    await call.listen();
    call.runtime.close();

    expect(call.llms[0]!.recordedCalls).toHaveLength(3);
    expect(call.turnStore.toolCalls.map((row) => row.callId)).toEqual(["c1"]);
    expect(agentTexts(call)).toEqual(["Order 451289 is processing."]);
  });

  it("uses the next model when the second request gives an error", async () => {
    const rateLimit = new AdapterError({
      stage: "llm",
      code: "llm_rate_limit",
      message: "limit",
      retryable: true,
    });
    const call = await start([
      [scriptedReply(CUT), { kind: "error", error: rateLimit, latencyMs: 5 }],
      [scriptedReply(GOOD)],
    ]);
    await call.speak();
    await call.listen();
    call.runtime.close();

    expect(call.llms.map((llm) => llm.recordedCalls.length)).toEqual([2, 1]);
    expect(agentTexts(call)).toEqual([GOOD]);
    expect(audioStarts(call)).toEqual(["reply"]);
  });
});
