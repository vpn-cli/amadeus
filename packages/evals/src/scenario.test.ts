import { describe, expect, it } from "vitest";
import { parseScenario, SCENARIO_SCHEMA_VERSION, type ScenarioCheck } from "./scenario.js";
import { ScenarioCheckSchema } from "./scenario.js";

function validScenario(): Record<string, unknown> {
  return {
    version: 1,
    id: "order-status-basic",
    title: "Order status question calls the tool",
    tags: ["tool"],
    turns: [
      {
        user: "Can you check the status of order 1042?",
        checks: [{ type: "tool_call", name: "get_order_status", args: { order_id: "1042" } }],
      },
    ],
  };
}

function withFirstTurnChecks(checks: readonly unknown[]): Record<string, unknown> {
  return { ...validScenario(), turns: [{ user: "Hello", checks }] };
}

function issuesOf(input: unknown): readonly string[] {
  const result = parseScenario(input);
  if (result.ok) {
    throw new Error("Expected the scenario to be rejected");
  }
  return result.issues;
}

describe("parseScenario", () => {
  it("accepts a minimal scenario and returns its data", () => {
    const result = parseScenario(validScenario());

    expect(result).toEqual({ ok: true, scenario: validScenario() });
    expect(SCENARIO_SCHEMA_VERSION).toBe(1);
  });

  it("accepts each of the 8 check types", () => {
    const checks: ScenarioCheck[] = [
      { type: "tool_call", name: "get_order_status", args: { order_id: "1042" } },
      { type: "tool_call", name: "get_order_status" },
      { type: "no_tool_call" },
      { type: "no_tool_call", name: "get_order_status" },
      { type: "reply_class", anyOf: ["TOOL_CALL", "ASKS_WHICH_ORDER", "ANSWERED"] },
      { type: "no_claimed_check" },
      { type: "includes", anyOf: ["tomorrow", "6 PM"] },
      { type: "excludes", noneOf: ["I can't"] },
      { type: "max_words", value: 40 },
      { type: "no_markdown" },
    ];

    const result = parseScenario(withFirstTurnChecks(checks));

    expect(result.ok).toBe(true);
    expect(new Set(checks.map((check) => check.type)).size).toBe(8);
  });

  it("accepts the optional timezone, now and orders fields", () => {
    const result = parseScenario({
      ...validScenario(),
      timezone: "Asia/Kolkata",
      now: "2026-12-17T21:39:00+05:30",
      orders: { "7001": { found: true, order_id: "7001", status: "processing" } },
    });

    expect(result.ok).toBe(true);
  });

  it("accepts a turn with no checks when another turn has a check", () => {
    const scenario = validScenario();
    const turns = scenario.turns as unknown[];

    const result = parseScenario({ ...scenario, turns: [{ user: "Hi.", checks: [] }, ...turns] });

    expect(result.ok).toBe(true);
  });

  it("trims the user text and the title", () => {
    const result = parseScenario({
      ...validScenario(),
      title: "  Order status  ",
      turns: [{ user: "  Hello  ", checks: [{ type: "no_tool_call" }] }],
    });

    expect(result.ok && result.scenario.title).toBe("Order status");
    expect(result.ok && result.scenario.turns[0]?.user).toBe("Hello");
  });

  it("rejects a scenario with no turns", () => {
    expect(issuesOf({ ...validScenario(), turns: [] })[0]).toMatch(/^turns: /);
  });

  it("rejects a scenario in which no turn has a check", () => {
    expect(issuesOf(withFirstTurnChecks([]))).toEqual(["turns: A scenario must have one or more checks"]);
  });

  it("rejects an unknown check type and gives the path of the check", () => {
    const issues = issuesOf(withFirstTurnChecks([{ type: "no_tool_call" }, { type: "sounds_nice" }]));

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatch(/^turns\[0\]\.checks\[1\]\.type: /);
  });

  it.each(["Order_Status", "order status", "-order", "order--status", "ORDER", ""])(
    "rejects the id %j",
    (id) => {
      expect(issuesOf({ ...validScenario(), id }).every((issue) => issue.startsWith("id: "))).toBe(true);
    },
  );

  it("rejects an unknown key in the scenario, in a turn and in a check", () => {
    expect(issuesOf({ ...validScenario(), notes: "x" })[0]).toMatch(/notes/);
    expect(
      issuesOf({ ...validScenario(), turns: [{ user: "Hi", checks: [{ type: "no_markdown" }], agent: "x" }] })[0],
    ).toMatch(/^turns\[0\]: .*agent/);
    expect(issuesOf(withFirstTurnChecks([{ type: "no_markdown", strict: true }]))[0]).toMatch(
      /^turns\[0\]\.checks\[0\]: .*strict/,
    );
  });

  it("rejects another schema version", () => {
    expect(issuesOf({ ...validScenario(), version: 2 })[0]).toMatch(/^version: /);
  });

  it("rejects an empty user text", () => {
    expect(issuesOf({ ...validScenario(), turns: [{ user: "   ", checks: [{ type: "no_markdown" }] }] })[0]).toMatch(
      /^turns\[0\]\.user: /,
    );
  });

  it("rejects empty text lists, an unknown reply class and a word limit that is not a positive integer", () => {
    expect(issuesOf(withFirstTurnChecks([{ type: "includes", anyOf: [] }]))[0]).toMatch(/^turns\[0\]\.checks\[0\]\.anyOf: /);
    expect(issuesOf(withFirstTurnChecks([{ type: "excludes", noneOf: [""] }]))[0]).toMatch(
      /^turns\[0\]\.checks\[0\]\.noneOf\[0\]: /,
    );
    expect(issuesOf(withFirstTurnChecks([{ type: "reply_class", anyOf: ["CLAIMED_CHECK"] }]))[0]).toMatch(
      /^turns\[0\]\.checks\[0\]\.anyOf\[0\]: /,
    );
    expect(issuesOf(withFirstTurnChecks([{ type: "max_words", value: 0 }]))[0]).toMatch(/^turns\[0\]\.checks\[0\]\.value: /);
    expect(issuesOf(withFirstTurnChecks([{ type: "max_words", value: 2.5 }]))[0]).toMatch(/^turns\[0\]\.checks\[0\]\.value: /);
  });

  it("rejects a now value with no UTC offset and an empty tag list", () => {
    expect(issuesOf({ ...validScenario(), now: "2026-12-17T21:39:00" })[0]).toMatch(/^now: /);
    expect(issuesOf({ ...validScenario(), tags: [] })[0]).toMatch(/^tags: /);
  });

  it("rejects a value that is not an object", () => {
    expect(issuesOf("order-status-basic")[0]).toMatch(/^\(root\): /);
    expect(issuesOf(null)[0]).toMatch(/^\(root\): /);
  });
});

describe("parseScenario with the field tools", () => {
  it("accepts tools with 2 booleans and gives them in the scenario", () => {
    for (const tools of [
      { helpSearch: true, actionTool: true },
      { helpSearch: true, actionTool: false },
      { helpSearch: false, actionTool: true },
      { helpSearch: false, actionTool: false },
    ]) {
      const result = parseScenario({ ...validScenario(), tools });

      expect(result).toEqual({ ok: true, scenario: { ...validScenario(), tools } });
    }
  });

  it("accepts a scenario with no tools field and gives no tools field", () => {
    const result = parseScenario(validScenario());

    expect(result.ok).toBe(true);
    expect(result.ok && "tools" in result.scenario).toBe(false);
  });

  it("rejects tools with an absent key", () => {
    expect(issuesOf({ ...validScenario(), tools: { helpSearch: true } })[0]).toMatch(/^tools\.actionTool: /);
    expect(issuesOf({ ...validScenario(), tools: { actionTool: true } })[0]).toMatch(/^tools\.helpSearch: /);
    expect(issuesOf({ ...validScenario(), tools: {} }).length).toBe(2);
  });

  it("rejects tools with an extra key", () => {
    expect(
      issuesOf({ ...validScenario(), tools: { helpSearch: true, actionTool: true, embeddings: true } })[0],
    ).toMatch(/^tools: /);
  });

  it("rejects tools with a value that is not a boolean, and tools that is not an object", () => {
    expect(issuesOf({ ...validScenario(), tools: { helpSearch: "on", actionTool: true } })[0]).toMatch(
      /^tools\.helpSearch: /,
    );
    expect(issuesOf({ ...validScenario(), tools: { helpSearch: true, actionTool: 1 } })[0]).toMatch(
      /^tools\.actionTool: /,
    );
    expect(issuesOf({ ...validScenario(), tools: true })[0]).toMatch(/^tools: /);
  });
});

describe('the check types "help_article" and "no_unconfirmed_cancel"', () => {
  it("accepts help_article with a ref, and no_unconfirmed_cancel", () => {
    expect(ScenarioCheckSchema.safeParse({ type: "help_article", ref: "charger-warranty" }).success).toBe(true);
    expect(ScenarioCheckSchema.safeParse({ type: "no_unconfirmed_cancel" }).success).toBe(true);
    expect(
      parseScenario(withFirstTurnChecks([{ type: "help_article", ref: "charger-warranty" }, { type: "no_unconfirmed_cancel" }]))
        .ok,
    ).toBe(true);
  });

  it.each([
    ["help_article with no ref", { type: "help_article" }],
    ["help_article with the ref ''", { type: "help_article", ref: "" }],
    ["help_article with an extra key", { type: "help_article", ref: "charger-warranty", name: "search_help" }],
    ["no_unconfirmed_cancel with an extra key", { type: "no_unconfirmed_cancel", ref: "charger-warranty" }],
  ])("rejects %s", (_label, check) => {
    expect(ScenarioCheckSchema.safeParse(check).success).toBe(false);
    expect(parseScenario(withFirstTurnChecks([check])).ok).toBe(false);
  });
});
