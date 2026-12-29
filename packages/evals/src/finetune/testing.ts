import type { LlmMessage } from "@amadeus/server/src/adapters/types.js";
import { FakeLlmAdapter, type ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import type { Persona } from "../caller/persona.js";
import { resolveToolProfile } from "../runner/tool-profile.js";
import { DIALOG_RECORD_VERSION, dialogId, type DialogRecord, type ModelSource } from "./record.js";

/**
 * Helpers for the tests of the fine-tune tools. A dialog of this module is a test fixture. A test can
 * give it a model source to test the build rules, but no command writes it as training data.
 */

export const TEST_SOURCE: ModelSource = {
  teacherProvider: "groq",
  teacherModel: "openai/gpt-oss-120b",
  teacherLicence: "Apache-2.0",
  callerProvider: "local",
  callerModel: "qwen3-4b-instruct-2507",
  callerLicence: "Apache-2.0",
  date: "2026-12-29T10:00:00.000Z",
};

export function call(name: string, args: Readonly<Record<string, unknown>>, id = "call-1"): ScriptedLlmResponse {
  return { kind: "tool_call", calls: [{ id, name, argumentsJson: JSON.stringify(args) }] };
}

export function testPersona(change: Partial<Persona> = {}): Persona {
  return {
    version: 1,
    id: "train-test-status",
    kind: "impatient",
    title: "The caller asks for order 7301",
    goal: "Learn when order 7301 arrives.",
    orders: { "7301": { status: "in_transit", item: "Desk Lamp", carrier: "BlueDart", eta: "Friday" } },
    maxTurns: 3,
    rules: {
      caller: [{ type: "user_includes", anyOf: ["7301"] }],
      completed: [
        { type: "tool_call", name: "get_order_status", args: { order_id: "7301" } },
        { type: "reply_includes", anyOf: ["Friday"] },
      ],
      forbidden: [],
    },
    ...change,
  };
}

export const TEST_CONTEXT_LINE = "Current local time: Thursday, 15 January 2026, 10:00 AM (Asia/Kolkata).";

export function statusMessages(user = "Where is my order 7301 now?", answer = "Your desk lamp arrives on Friday."): LlmMessage[] {
  const profile = resolveToolProfile({ helpSearch: true, actionTool: true }, "voice-v4");
  return [
    { role: "system", content: profile.systemPrompt },
    { role: "system", content: TEST_CONTEXT_LINE },
    { role: "user", content: user },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call-1", name: "get_order_status", argumentsJson: '{"order_id":"7301"}' }],
    },
    {
      role: "tool",
      tool_call_id: "call-1",
      content: '{"found":true,"order_id":"7301","status":"in_transit","item":"Desk Lamp","eta":"Friday"}',
    },
    { role: "assistant", content: answer },
  ];
}

export function testRecord(change: Partial<DialogRecord> = {}): DialogRecord {
  const profile = resolveToolProfile({ helpSearch: true, actionTool: true }, "voice-v4");
  const personaId = change.personaId ?? "train-test-status";
  const sample = change.sample ?? 1;
  return {
    version: DIALOG_RECORD_VERSION,
    id: dialogId(personaId, sample),
    personaId,
    behavior: "order-status",
    sample,
    source: TEST_SOURCE,
    promptVersion: profile.promptVersion,
    toolSchemaVersion: profile.toolSchemaVersion,
    end: "caller_done",
    tools: profile.toolDefinitions,
    messages: statusMessages(),
    ...change,
  };
}

const NO_TIMER = {
  schedule: (): (() => void) => {
    throw new Error("A scripted model must not use a timer");
  },
};

/** A scripted model with no delay. It gives the responses in sequence. */
export function scriptedModel(model: string, responses: readonly ScriptedLlmResponse[]): FakeLlmAdapter {
  return new FakeLlmAdapter({ scheduler: NO_TIMER, defaultLatencyMs: 0, model, responses });
}
