import { describe, expect, it } from "vitest";
import { recordCallerCall } from "../caller/record-replay.js";
import { CALLER_TEST_RECORDED_AT, scriptedAgents, scriptedCaller } from "../caller/testing.js";
import { reply } from "../report/testing.js";
import { resolveToolProfile } from "../runner/tool-profile.js";
import { assembleDialog, dialogTurns, parseDialogRecord, sourceProblem } from "./record.js";
import { call, TEST_SOURCE, testPersona, testRecord } from "./testing.js";

const TOOLS = { helpSearch: true, actionTool: true };

async function recordTest(caller: readonly (string | null)[], agent: Parameters<typeof scriptedAgents>[0]) {
  const agents = scriptedAgents(agent);
  const recorded = await recordCallerCall(testPersona({ maxTurns: 8 }), {
    llmAdapters: agents,
    callerAdapter: scriptedCaller(caller),
    recordedAt: CALLER_TEST_RECORDED_AT,
    promptVersion: "voice-v4",
    tools: TOOLS,
  });
  const entries = (recorded.recording?.entries ?? []).filter((entry) => entry.request.model === agents[0]?.model);
  return assembleDialog(
    entries,
    recorded.run.turns.map((turn) => turn.user),
  );
}

describe("sourceProblem", () => {
  it("permits a record with complete source fields", () => {
    expect(sourceProblem(testRecord())).toBeNull();
  });

  it("refuses a fixture and names the reason", () => {
    expect(sourceProblem({ ...testRecord(), source: "fixture" })).toEqual({
      cause: "fixture",
      reason: "The source is fixture: the terms of coding assistants limit the use of their output to train models.",
    });
  });

  it.each([
    ["no source", undefined],
    ["an empty source", {}],
    ["no licence", { ...TEST_SOURCE, teacherLicence: "" }],
    ["no date", { ...TEST_SOURCE, date: undefined }],
  ])("refuses a record with %s", (_name, source) => {
    expect(sourceProblem({ ...testRecord(), source })).toEqual({
      cause: "no_source",
      reason: "The record has no complete source fields, so its licence is not known.",
    });
  });

  it("refuses a teacher and a caller that are not in the allow-list", () => {
    expect(sourceProblem({ source: { ...TEST_SOURCE, teacherProvider: "gemini", teacherModel: "gemini-3" } })).toEqual({
      cause: "model_refused",
      reason: expect.stringContaining("Gemini API terms") as string,
    });
    expect(sourceProblem({ source: { ...TEST_SOURCE, callerModel: "llama-3.2-3b" } })?.reason).toContain(
      "The caller model",
    );
  });
});

describe("parseDialogRecord", () => {
  it("accepts a valid record, also a fixture", () => {
    expect(parseDialogRecord(testRecord())).toEqual({ ok: true, record: testRecord() });
    expect(parseDialogRecord(testRecord({ source: "fixture" })).ok).toBe(true);
  });

  it("gives the path of the first problem", () => {
    expect(parseDialogRecord({ ...testRecord(), id: "other-s1" })).toEqual({
      ok: false,
      reason: "id: The id must be <personaId>-s<sample>",
    });
    expect(parseDialogRecord({ ...testRecord(), behavior: "x" }).ok).toBe(false);
  });
});

describe("assembleDialog", () => {
  it("keeps all turns, also the turns that the history limit of a request removed", async () => {
    const long = "This lamp has a long description. ".repeat(20).trim();
    const users = Array.from({ length: 6 }, (_, index) => `Tell me more about order 7301, part ${index + 1}.`);
    const result = await recordTest(
      [...users, null],
      [
        call("get_order_status", { order_id: "7301" }),
        reply("It arrives on Friday."),
        ...users.slice(1).map(() => reply(long)),
      ],
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.messages[0]).toEqual({
      role: "system",
      content: resolveToolProfile(TOOLS, "voice-v4").systemPrompt,
    });
    expect(result.messages.filter(({ role }) => role === "user").map(({ content }) => content)).toEqual(users);
    expect(result.messages.slice(1, 7).map(({ role }) => role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "assistant",
      "system",
    ]);
    expect(result.messages[1]?.content).toContain("Current local time:");
    expect(result.tools.map(({ name }) => name)).toEqual(["get_order_status", "search_help", "cancel_order"]);
  });

  it("uses only the second reply when the first reply was cut", async () => {
    const result = await recordTest(
      ["Where is order 7301?", null],
      [reply("Your order number is"), reply("It arrives on Friday.")],
    );
    expect(result.ok && result.messages.filter(({ role }) => role === "assistant")).toEqual([
      { role: "assistant", content: "It arrives on Friday." },
    ]);
  });

  it("refuses a dialog with a different number of turns and a final reply that is cut", async () => {
    expect(assembleDialog([], ["Hello."])).toEqual({
      ok: false,
      reason: "The call has 1 turns, but the requests show 0.",
    });
    const request = { model: "m", toolChoice: "auto" as const, tools: [], messages: [
      { role: "system" as const, content: "s" },
      { role: "user" as const, content: "Hello." },
    ] };
    const entry = (text: string, finishReason: "stop" | "length") => ({
      key: "k",
      request,
      events: [{ type: "token" as const, text }, { type: "done" as const, finishReason }],
    });
    for (const bad of [entry("I am sorry,", "stop"), entry("Hello there.", "length"), entry(" ", "stop")]) {
      expect(assembleDialog([bad], ["Hello."])).toEqual({ ok: false, reason: "Turn 1: the final reply is not complete." });
    }
  });
});

describe("dialogTurns", () => {
  it("gives the user text, the reply, the calls and the results of each turn", () => {
    expect(dialogTurns(testRecord().messages)).toEqual([
      {
        user: "Where is my order 7301 now?",
        reply: "Your desk lamp arrives on Friday.",
        finalReply: "Your desk lamp arrives on Friday.",
        toolCalls: [{ name: "get_order_status", args: { order_id: "7301" } }],
        toolResults: [
          {
            name: "get_order_status",
            args: { order_id: "7301" },
            resultJson: '{"found":true,"order_id":"7301","status":"in_transit","item":"Desk Lamp","eta":"Friday"}',
            ok: true,
          },
        ],
      },
    ]);
  });
});
