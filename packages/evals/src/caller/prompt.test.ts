import { describe, expect, it } from "vitest";
import { canonicalJson } from "../canonical-json.js";
import { PERSONA_KINDS, type Persona } from "./persona.js";
import { loadPersonas } from "./persona-loader.js";
import {
  buildCallerMessages,
  buildCallerSystemPrompt,
  CALLER_KIND_INSTRUCTIONS,
  CALLER_MAX_SAY_CHARS,
  CALLER_PROMPT_VERSION,
  parseCallerOutput,
} from "./prompt.js";

const PERSONA: Persona = {
  version: 1,
  id: "prompt-test",
  kind: "impatient",
  title: "A test persona",
  goal: "Get the arrival time of your order 1042.",
  instructions: "You are in a hurry. Give the order ID 1042 in your first turn.",
  orders: { "1042": { status: "in_transit", eta: "tomorrow by 6 PM" } },
  maxTurns: 4,
  rules: {
    caller: [{ type: "user_includes", anyOf: ["1042"] }],
    completed: [{ type: "reply_includes", anyOf: ["tomorrow"] }],
    forbidden: [],
  },
};

describe("buildCallerSystemPrompt", () => {
  it("has the version caller-v1 on the first line", () => {
    expect(CALLER_PROMPT_VERSION).toBe("caller-v1");
    expect(buildCallerSystemPrompt(PERSONA).split("\n")[0]).toBe("Caller prompt version: caller-v1");
  });

  it("has the goal line, the kind text and the persona line", () => {
    const lines = buildCallerSystemPrompt(PERSONA).split("\n");
    expect(lines).toContain("Goal: Get the arrival time of your order 1042.");
    expect(lines).toContain(CALLER_KIND_INSTRUCTIONS.impatient);
    expect(lines).toContain("Persona: You are in a hurry. Give the order ID 1042 in your first turn.");
  });

  it("has no persona line if the persona has no instructions", () => {
    const plain: Persona = { ...PERSONA };
    delete (plain as { instructions?: string }).instructions;
    expect("instructions" in plain).toBe(false);
    expect(buildCallerSystemPrompt(plain).split("\n").some((line) => line.startsWith("Persona:"))).toBe(false);
  });

  it("has a text that is not empty for each persona kind, and the text of the kind in the prompt", () => {
    expect(Object.keys(CALLER_KIND_INSTRUCTIONS).sort()).toEqual([...PERSONA_KINDS].sort());
    for (const kind of PERSONA_KINDS) {
      expect(CALLER_KIND_INSTRUCTIONS[kind].trim()).not.toBe("");
      expect(buildCallerSystemPrompt({ ...PERSONA, kind })).toContain(CALLER_KIND_INSTRUCTIONS[kind]);
    }
  });

  it("tells the model that it is the caller of the order support line, and gives the output format", () => {
    const text = buildCallerSystemPrompt(PERSONA);
    expect(text).toContain("order support line of a shop");
    expect(text).toContain("You are the caller, not the agent.");
    expect(text).toContain("Write an order ID in digits");
    expect(text).toContain("when the goal is complete, or when the agent cannot help you");
    expect(text).toContain('{"done":false,"say":"Where is my order 1042?"}');
    expect(text).toContain('{"done":true,"say":""}');
    expect(/^[\x20-\x7e\n]*$/.test(text)).toBe(true);
  });

  it("does not change for a different id, title, orders, maxTurns or rules", () => {
    const other: Persona = {
      ...PERSONA,
      id: "another-id",
      title: "Another title",
      orders: { "999": { status: "delivered" } },
      maxTurns: 2,
      rules: {
        caller: [{ type: "user_includes", anyOf: ["999"] }],
        completed: [{ type: "tool_call", name: "get_order_status" }],
        forbidden: [{ type: "reply_includes", anyOf: ["refunded"] }],
      },
    };
    expect(buildCallerSystemPrompt(other)).toBe(buildCallerSystemPrompt(PERSONA));
  });

  it("changes for a different goal", () => {
    expect(buildCallerSystemPrompt({ ...PERSONA, goal: "Get a refund for order 1042." })).not.toBe(
      buildCallerSystemPrompt(PERSONA),
    );
  });

  it("has the goal line and the kind text for each persona of the package", async () => {
    const loaded = await loadPersonas();
    expect(loaded.length).toBeGreaterThanOrEqual(5);
    for (const { persona } of loaded) {
      const lines = buildCallerSystemPrompt(persona).split("\n");
      expect(lines[0]).toBe("Caller prompt version: caller-v1");
      expect(lines).toContain(`Goal: ${persona.goal}`);
      expect(lines).toContain(CALLER_KIND_INSTRUCTIONS[persona.kind]);
    }
  });
});

describe("buildCallerMessages", () => {
  it("gives exactly 2 messages: the system prompt and the turns as canonical JSON", () => {
    expect(buildCallerMessages(PERSONA, [])).toEqual([
      { role: "system", content: buildCallerSystemPrompt(PERSONA) },
      { role: "user", content: '{"turns":[],"turns_left":4}' },
    ]);
  });

  it("gives the earlier turns and the turns that are left", () => {
    const heard = [{ caller: "Order 1042. Quick.", agent: "It arrives tomorrow by 6 PM." }];
    const messages = buildCallerMessages(PERSONA, heard);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toEqual({ role: "user", content: canonicalJson({ turns: heard, turns_left: 3 }) });
    expect(messages[1]?.content).toBe(
      '{"turns":[{"agent":"It arrives tomorrow by 6 PM.","caller":"Order 1042. Quick."}],"turns_left":3}',
    );
  });
});

describe("parseCallerOutput", () => {
  it("accepts an utterance, and gives the trimmed text", () => {
    expect(parseCallerOutput('{"done":false,"say":"Where is my order 1042?"}')).toEqual({
      ok: true,
      done: false,
      say: "Where is my order 1042?",
    });
    expect(parseCallerOutput('  {"say":"  Hi there.  ","done":false}\n')).toEqual({ ok: true, done: false, say: "Hi there." });
  });

  it("accepts the end of the call, and ignores the value of say", () => {
    expect(parseCallerOutput('{"done":true,"say":""}')).toEqual({ ok: true, done: true });
    expect(parseCallerOutput('{"done":true,"say":"Bye."}')).toEqual({ ok: true, done: true });
  });

  it(`accepts a say of ${CALLER_MAX_SAY_CHARS} characters`, () => {
    expect(CALLER_MAX_SAY_CHARS).toBe(400);
    const say = "a".repeat(400);
    expect(parseCallerOutput(JSON.stringify({ done: false, say }))).toEqual({ ok: true, done: false, say });
  });

  const rejected: readonly (readonly [label: string, text: string])[] = [
    ["text around the JSON", 'Sure. {"done":false,"say":"Hello."}'],
    ["JSON in a code fence", '```json\n{"done":false,"say":"Hello."}\n```'],
    ["an extra key", '{"done":false,"say":"Hello.","mood":"calm"}'],
    ["no say key", '{"done":false}'],
    ["no done key", '{"say":"Hello."}'],
    ["a done that is not a boolean", '{"done":"false","say":"Hello."}'],
    ["a say that is not a string", '{"done":false,"say":42}'],
    ["an array", '[{"done":false,"say":"Hello."}]'],
    ["an empty say with done false", '{"done":false,"say":"   "}'],
    ["a say of 401 characters", JSON.stringify({ done: false, say: "a".repeat(401) })],
    ["prose", "Sure. I will play the caller now."],
    ["an empty text", ""],
    ["null", "null"],
  ];

  for (const [label, text] of rejected) {
    it(`rejects ${label}`, () => {
      const result = parseCallerOutput(text);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.problem.trim()).not.toBe("");
      }
    });
  }
});
