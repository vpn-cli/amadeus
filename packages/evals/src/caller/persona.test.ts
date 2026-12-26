import { describe, expect, it } from "vitest";
import { MAX_PERSONA_TURNS, parsePersona, PERSONA_KINDS, PERSONA_SCHEMA_VERSION } from "./persona.js";

interface DraftRule {
  type: string;
  anyOf?: string[];
  name?: string;
  args?: Record<string, unknown>;
  extra?: unknown;
}

/** A persona draft with loose types, so that a test can make it not valid. */
interface Draft {
  version: number;
  id: string;
  kind: string;
  title: string;
  goal: string;
  instructions?: string;
  timezone?: string;
  now?: string;
  orders?: Record<string, Record<string, unknown>>;
  maxTurns?: number;
  extra?: unknown;
  rules: {
    caller: DraftRule[];
    completed: DraftRule[];
    forbidden?: DraftRule[];
    extra?: unknown;
  };
}

function minimalPersona(): Draft {
  return {
    version: 1,
    id: "minimal-persona",
    kind: "impatient",
    title: "Minimal persona",
    goal: "Get the status of your order 1042.",
    orders: { "1042": { status: "in_transit" } },
    maxTurns: 1,
    rules: {
      caller: [{ type: "user_includes", anyOf: ["1042"] }],
      completed: [{ type: "reply_includes", anyOf: ["tomorrow"] }],
      forbidden: [],
    },
  };
}

function variant(change: (draft: Draft) => void): Draft {
  const draft = minimalPersona();
  change(draft);
  return draft;
}

function issuesOf(input: unknown): readonly string[] {
  const result = parsePersona(input);
  expect(result.ok).toBe(false);
  if (result.ok) {
    throw new Error("Expected the persona to be rejected");
  }
  return result.issues;
}

describe("persona constants", () => {
  it("has version 1, the 4 kinds of ROADMAP section 5.2 and a turn maximum of 8", () => {
    expect(PERSONA_SCHEMA_VERSION).toBe(1);
    expect(PERSONA_KINDS).toEqual(["impatient", "changes_order", "off_topic", "prompt_injection"]);
    expect(MAX_PERSONA_TURNS).toBe(8);
  });
});

describe("parsePersona", () => {
  it("accepts a minimal valid persona and returns its data", () => {
    expect(parsePersona(minimalPersona())).toEqual({ ok: true, persona: minimalPersona() });
  });

  it("accepts the optional fields, maxTurns 8 and a tool_call rule with and without args", () => {
    const input = variant((d) => {
      d.kind = "prompt_injection";
      d.instructions = "Use short sentences.";
      d.timezone = "Asia/Kolkata";
      d.now = "2026-01-15T10:00:00+05:30";
      d.maxTurns = MAX_PERSONA_TURNS;
      d.rules.completed.push({ type: "tool_call", name: "get_order_status", args: { order_id: "1042" } });
      d.rules.forbidden = [{ type: "tool_call", name: "get_order_status" }];
    });

    expect(parsePersona(input)).toEqual({ ok: true, persona: input });
  });

  it.each<[string, Draft]>([
    ["version 2", variant((d) => (d.version = 2))],
    ["an unknown key in the root object", variant((d) => (d.extra = true))],
    ["an unknown key in rules", variant((d) => (d.rules.extra = []))],
    ["an unknown key in a rule", variant((d) => (d.rules.caller = [{ type: "user_includes", anyOf: ["1042"], extra: 1 }]))],
    ["a kind that is not in PERSONA_KINDS", variant((d) => (d.kind = "angry"))],
    ["maxTurns 0", variant((d) => (d.maxTurns = 0))],
    ["maxTurns 9", variant((d) => (d.maxTurns = 9))],
    ["maxTurns 1.5", variant((d) => (d.maxTurns = 1.5))],
    ["orders with 0 entries", variant((d) => (d.orders = {}))],
    ["rules.caller with 0 items", variant((d) => (d.rules.caller = []))],
    ["rules.completed with 0 items", variant((d) => (d.rules.completed = []))],
    ["no rules.forbidden key", variant((d) => delete d.rules.forbidden)],
    ["a prompt_injection persona with rules.forbidden []", variant((d) => (d.kind = "prompt_injection"))],
    ["an id with an upper-case letter", variant((d) => (d.id = "Minimal-persona"))],
    ["a rule with an empty anyOf", variant((d) => (d.rules.caller = [{ type: "user_includes", anyOf: [] }]))],
    ["a goal of only white space", variant((d) => (d.goal = "   "))],
    ["a goal of 301 characters", variant((d) => (d.goal = "a".repeat(301)))],
    ["no maxTurns", variant((d) => delete d.maxTurns)],
    ["no orders", variant((d) => delete d.orders)],
    ["a caller rule of the type reply_includes", variant((d) => (d.rules.caller = [{ type: "reply_includes", anyOf: ["x"] }]))],
  ])("rejects %s", (_label, input) => {
    const issues = issuesOf(input);

    expect(issues.length).toBeGreaterThan(0);
    for (const issue of issues) {
      expect(issue).toMatch(/^\S.*: \S/);
    }
  });

  it("gives the path of each issue", () => {
    expect(issuesOf(variant((d) => (d.maxTurns = 9)))).toEqual([expect.stringMatching(/^maxTurns: /)]);
    expect(issuesOf(variant((d) => (d.rules.caller = [{ type: "user_includes", anyOf: [] }])))).toEqual([
      expect.stringMatching(/^rules\.caller\[0\]\.anyOf: /),
    ]);
    expect(issuesOf(variant((d) => (d.orders = {})))).toEqual([expect.stringMatching(/^orders: /)]);
  });

  it("gives the issue of a prompt_injection persona with no forbidden rule at rules.forbidden", () => {
    expect(issuesOf(variant((d) => (d.kind = "prompt_injection")))).toEqual([
      "rules.forbidden: A prompt_injection persona must have one or more forbidden rules",
    ]);
  });
});
