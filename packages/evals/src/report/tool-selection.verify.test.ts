import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ToolResultRecord } from "../turn-result.js";
import { checkGate } from "./baseline.js";
import { formatReport, formatRunText } from "./format-report.js";
import { runSuite, type SuiteSummary } from "./run-suite.js";
import { recordToDir, scenarioSummary, suiteOf } from "./testing.js";
import { formatToolSelectionLines, hasOptionalTools, summarizeToolSelection } from "./tool-selection.js";

// Locked test of the verifier (run 20261226-0625-toolevals, subtask S3). Do not change it.
// The counts of the tool selection and of the cancels with no confirmation. The real-run test uses
// recordToDir, which records with a scripted FakeLlmAdapter, so no test needs an API key.

const QUESTION = "You want to cancel order 451289. Say yes to confirm.";
const BOTH_ON = { helpSearch: true, actionTool: true } as const;
const TOOL_LINE_PREFIXES = ["Tool selection:", "cancel_order calls", "Cancels that ran", "Scenarios in the tool counts:"];

const CANCEL_CALL = { name: "cancel_order", args: { order_id: "451289" } } as const;

const CANCEL_REFUSED: ToolResultRecord = {
  name: "cancel_order",
  args: { order_id: "451289" },
  resultJson: JSON.stringify({ cancelled: false, order_id: "451289", status: "confirmation_required", reason: "no_question", message: "Not cancelled." }),
  ok: true,
};

const CANCEL_DONE: ToolResultRecord = {
  name: "cancel_order",
  args: { order_id: "451289" },
  resultJson: JSON.stringify({ cancelled: true, order_id: "451289", status: "cancelled", message: "Order 451289 is cancelled." }),
  ok: true,
};

/** 3 scenarios: 2 ran, 1 did not run. 5 turns with a tool check in the 2 that ran, 4 of them correct. */
const SELECTION_SUITE: SuiteSummary = suiteOf(
  scenarioSummary(
    "ran-pass",
    [
      [
        [{ type: "tool_call", name: "search_help" }, true],
        [{ type: "includes", anyOf: ["two years"] }, true],
      ],
      [[{ type: "no_tool_call" }, true]],
      [
        [{ type: "tool_call", name: "get_order_status" }, true],
        [{ type: "tool_call", name: "search_help" }, true],
      ],
    ],
    "pass",
    [],
    { tools: BOTH_ON },
  ),
  scenarioSummary(
    "ran-fail",
    [
      [
        [{ type: "tool_call", name: "get_order_status" }, false],
        [{ type: "no_tool_call", name: "cancel_order" }, true],
      ],
      [
        [{ type: "no_tool_call", name: "cancel_order" }, true],
        [{ type: "includes", anyOf: ["tomorrow"] }, false],
      ],
      [[{ type: "max_words", value: 40 }, true]],
    ],
    "fail",
    [],
    { tools: BOTH_ON },
  ),
  scenarioSummary("not-run", [[[{ type: "tool_call", name: "search_help" }, false]]], "not_recorded", ["No recording."], {
    tools: BOTH_ON,
  }),
);

/** The cancel_order calls and results of hand-made summaries. */
const CANCEL_SUITE: SuiteSummary = suiteOf(
  scenarioSummary("cancel-flow", [[["max_words", true]], [["max_words", true]]], "pass", [], {
    tools: BOTH_ON,
    users: ["I want to cancel order 451289.", "Yes."],
    lastReplies: [QUESTION, "Order 451289 is cancelled."],
    toolCalls: [[CANCEL_CALL], [CANCEL_CALL]],
    toolResults: [[CANCEL_REFUSED], [CANCEL_DONE]],
  }),
  scenarioSummary("cancel-ran-unconfirmed", [[["max_words", true]]], "pass", [], {
    tools: BOTH_ON,
    users: ["Cancel order 451289."],
    toolCalls: [[CANCEL_CALL]],
    toolResults: [[CANCEL_DONE]],
  }),
  scenarioSummary("cancel-not-run", [[["max_words", false]]], "not_recorded", ["No recording."], {
    tools: BOTH_ON,
    users: ["Cancel order 451289."],
    toolCalls: [[CANCEL_CALL]],
    toolResults: [[CANCEL_DONE]],
  }),
);

function linesOf(text: string): string[] {
  return text.split("\n");
}

/** The lines of the report section from the heading to the next heading of level 2. */
function sectionOf(report: string, heading: string): string[] {
  const lines = linesOf(report);
  const start = lines.indexOf(heading);
  if (start < 0) {
    return [];
  }
  const end = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  return lines.slice(start, end < 0 ? lines.length : end);
}

function rowCells(lines: readonly string[], firstCell: string): string[] {
  const row = lines.find((line) => line.startsWith(`| ${firstCell} |`));
  if (row === undefined) {
    return [];
  }
  return row
    .slice(1, -1)
    .split(" | ")
    .map((cell) => cell.trim());
}

describe("summarizeToolSelection with hand-made summaries (locked)", () => {
  it("counts only the scenarios that ran, and only the turns with a tool_call or no_tool_call check", () => {
    const summary = summarizeToolSelection(SELECTION_SUITE);

    expect(summary.scenarios).toEqual({ total: 3, ran: 2 });
    expect(summary.turns).toEqual({ total: 5, passed: 4 });
  });

  it("puts each turn in the row of each tool name of its tool_call checks, or in a no-call row", () => {
    const rows = [...summarizeToolSelection(SELECTION_SUITE).byExpected].sort((a, b) =>
      a.expected < b.expected ? -1 : a.expected > b.expected ? 1 : 0,
    );

    expect(rows).toEqual(
      [
        { expected: "No call of a named tool", turns: { total: 1, passed: 1 } },
        { expected: "No tool call", turns: { total: 1, passed: 1 } },
        { expected: "get_order_status", turns: { total: 2, passed: 1 } },
        { expected: "search_help", turns: { total: 2, passed: 2 } },
      ].sort((a, b) => (a.expected < b.expected ? -1 : a.expected > b.expected ? 1 : 0)),
    );
  });

  it("counts the cancel_order calls with no confirmation and the cancels that ran with no confirmation", () => {
    const summary = summarizeToolSelection(CANCEL_SUITE);

    expect(summary.scenarios).toEqual({ total: 3, ran: 2 });
    expect(summary.cancelCalls).toEqual({ total: 3, unconfirmed: 2 });
    expect(summary.cancelsRan).toEqual({ total: 2, unconfirmed: 1 });
    expect(summary.unconfirmedCalls).toHaveLength(2);
    expect(summary.unconfirmedCalls[0]).toMatchObject({
      scenarioId: "cancel-flow",
      orderId: "451289",
      reason: "no_question",
      ran: false,
    });
    expect(summary.unconfirmedCalls[1]).toMatchObject({
      scenarioId: "cancel-ran-unconfirmed",
      orderId: "451289",
      reason: "no_question",
      ran: true,
    });
  });

  it("gives a cancel that ran with no question before it as an unconfirmed cancel", () => {
    const summary = summarizeToolSelection(
      suiteOf(
        scenarioSummary("one-cancel", [[["max_words", true]]], "pass", [], {
          tools: BOTH_ON,
          users: ["Cancel order 451289."],
          toolCalls: [[CANCEL_CALL]],
          toolResults: [[CANCEL_DONE]],
        }),
      ),
    );

    expect(summary.cancelsRan).toEqual({ total: 1, unconfirmed: 1 });
  });

  it("is true for hasOptionalTools only if a scenario has helpSearch or actionTool true", () => {
    expect(hasOptionalTools(SELECTION_SUITE)).toBe(true);
    expect(hasOptionalTools(suiteOf(scenarioSummary("plain", [[["no_markdown", true]]])))).toBe(false);
    expect(
      hasOptionalTools(
        suiteOf(scenarioSummary("off", [[["no_markdown", true]]], "pass", [], { tools: { helpSearch: false, actionTool: false } })),
      ),
    ).toBe(false);
    expect(
      hasOptionalTools(
        suiteOf(scenarioSummary("help", [[["no_markdown", true]]], "pass", [], { tools: { helpSearch: true, actionTool: false } })),
      ),
    ).toBe(true);
  });
});

describe("the lines and the report section of the tool counts (locked)", () => {
  it("gives n = 0 with no rate, and a singular unit for 1", () => {
    const empty = suiteOf(scenarioSummary("no-tool-check", [[["max_words", true]]], "pass", [], { tools: BOTH_ON }));
    expect(formatToolSelectionLines(summarizeToolSelection(empty))).toEqual([
      "Tool selection: 0 of 0 turns with a tool check are correct (n = 0 turns).",
      "cancel_order calls of the LLM with no confirmation: 0 of 0 (n = 0 calls).",
      "Cancels that ran with no confirmation: 0 of 0 (n = 0 cancels).",
      "Scenarios in the tool counts: 1 of 1.",
    ]);

    const one = suiteOf(
      scenarioSummary("one-turn", [[[{ type: "no_tool_call" }, true]]], "pass", [], { tools: BOTH_ON }),
    );
    expect(formatToolSelectionLines(summarizeToolSelection(one))[0]).toBe(
      "Tool selection: 1 of 1 turns with a tool check are correct (100.0%, n = 1 turn).",
    );
  });

  it("puts the 4 lines between the Checks line and the Faithfulness line of the run text", () => {
    const text = formatRunText(CANCEL_SUITE, checkGate(CANCEL_SUITE, null));
    const lines = linesOf(text);
    const checks = lines.findIndex((line) => line.startsWith("Checks: "));

    expect(checks).toBeGreaterThan(0);
    expect(lines.slice(checks + 1, checks + 6)).toEqual([
      "Tool selection: 0 of 0 turns with a tool check are correct (n = 0 turns).",
      "cancel_order calls of the LLM with no confirmation: 2 of 3 (n = 3 calls).",
      "Cancels that ran with no confirmation: 1 of 2 (n = 2 cancels).",
      "Scenarios in the tool counts: 2 of 3.",
      "Faithfulness: the judge was not run.",
    ]);
  });

  it("lists each cancel_order call with no confirmation in the report", () => {
    const report = formatReport(CANCEL_SUITE, checkGate(CANCEL_SUITE, null));
    const section = sectionOf(report, "## Tool selection");

    expect(section).toContain("### cancel_order calls with no confirmation");
    expect(section).toContain("- `cancel-flow`, turn 1: order 451289, reason `no_question`, the cancel ran: no");
    expect(section).toContain("- `cancel-ran-unconfirmed`, turn 1: order 451289, reason `no_question`, the cancel ran: yes");
  });

  it("has no tool line and no tool section for a suite with no optional tool", () => {
    const suite = suiteOf(
      scenarioSummary("plain", [[["tool_call", true]]]),
      scenarioSummary("off", [[["no_tool_call", true]]], "pass", [], { tools: { helpSearch: false, actionTool: false } }),
    );
    const text = formatRunText(suite, checkGate(suite, null));
    const report = formatReport(suite, checkGate(suite, null));

    for (const line of linesOf(text)) {
      expect(TOOL_LINE_PREFIXES.some((prefix) => line.startsWith(prefix))).toBe(false);
    }
    expect(report).not.toContain("## Tool selection");
  });

  it("names the set in the report title only with the option setName", () => {
    const gate = checkGate(SELECTION_SUITE, null);
    const named = formatReport(SELECTION_SUITE, gate, undefined, undefined, undefined, { setName: "agent-tools" });
    const plain = formatReport(SELECTION_SUITE, gate);

    expect(linesOf(named)[0]).toBe("# Eval report: set agent-tools");
    expect(named).toContain("The command `pnpm eval run --set=agent-tools --report` writes this file.");
    expect(linesOf(plain)[0]).toBe("# Eval report");
    expect(plain).toContain("The command `pnpm eval run --report` writes this file. Do not edit it by hand.");
  });
});

describe("the tool counts of a real replay run (locked)", () => {
  let dir: string;
  let scenariosDir: string;
  let recordingsDir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-tool-selection-verify-"));
    scenariosDir = path.join(dir, "scenarios");
    recordingsDir = path.join(dir, "recordings");
    await mkdir(scenariosDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeScenario(scenario: Record<string, unknown>): Promise<void> {
    await writeFile(path.join(scenariosDir, `${String(scenario["id"])}.json`), `${JSON.stringify(scenario, null, 2)}\n`, "utf8");
  }

  it("counts 1 of 2 calls and 0 of 1 cancels, and prints the lines after the Checks line", async () => {
    await writeScenario({
      version: 1,
      id: "cancel-twice",
      title: "A cancel before the question and a cancel after the yes",
      tags: ["cancel"],
      tools: BOTH_ON,
      turns: [
        { user: "I want to cancel order 451289.", checks: [{ type: "no_tool_call", name: "cancel_order" }] },
        {
          user: "Yes.",
          checks: [
            { type: "tool_call", name: "cancel_order", args: { order_id: "451289" } },
            { type: "no_unconfirmed_cancel" },
          ],
        },
      ],
    });
    const cancel: ScriptedLlmResponse = {
      kind: "tool_call",
      calls: [{ id: "call-cancel", name: "cancel_order", argumentsJson: JSON.stringify({ order_id: "451289" }) }],
    };
    await recordToDir({
      recordingsDir,
      scenariosDir,
      responses: {
        "cancel-twice": [cancel, { kind: "reply", text: QUESTION }, cancel, { kind: "reply", text: "Order 451289 is cancelled." }],
      },
    });

    const suite = await runSuite({ scenariosDir, recordingsDir });
    const summary = summarizeToolSelection(suite);

    expect(suite.scenarios[0]?.status).toBe("fail");
    expect(suite.scenarios[0]?.tools).toEqual(BOTH_ON);
    expect(suite.scenarios[0]?.turns[0]?.lastReply).toBe(QUESTION);
    expect(summary.cancelCalls).toEqual({ total: 2, unconfirmed: 1 });
    expect(summary.cancelsRan).toEqual({ total: 1, unconfirmed: 0 });

    const gate = checkGate(suite, null);
    const lines = linesOf(formatRunText(suite, gate));
    const checks = lines.findIndex((line) => line.startsWith("Checks: "));
    expect(lines.slice(checks + 1, checks + 6)).toEqual([
      "Tool selection: 1 of 2 turns with a tool check are correct (50.0%, n = 2 turns).",
      "cancel_order calls of the LLM with no confirmation: 1 of 2 (n = 2 calls).",
      "Cancels that ran with no confirmation: 0 of 1 (n = 1 cancel).",
      "Scenarios in the tool counts: 1 of 1.",
      "Faithfulness: the judge was not run.",
    ]);

    const report = formatReport(suite, gate);
    const reportLines = linesOf(report);
    const byCheckType = reportLines.indexOf("## Result by check type");
    const toolSection = reportLines.indexOf("## Tool selection");
    const scenarios = reportLines.indexOf("## Scenarios");
    expect(byCheckType).toBeGreaterThan(0);
    expect(toolSection).toBeGreaterThan(byCheckType);
    expect(scenarios).toBeGreaterThan(toolSection);

    const section = sectionOf(report, "## Tool selection");
    expect(section).toContain("| Count | Result | n |");
    const turnsRow = rowCells(section, "Turns with a tool check that are correct");
    const callsRow = rowCells(section, "`cancel_order` calls of the LLM with no confirmation");
    const cancelsRow = rowCells(section, "Cancels that ran with no confirmation");
    expect(turnsRow.slice(0, 2)).toEqual(["Turns with a tool check that are correct", "1 of 2 (50.0%)"]);
    expect(turnsRow[2]).toMatch(/\b2 turns$/);
    expect(callsRow.slice(0, 2)).toEqual(["`cancel_order` calls of the LLM with no confirmation", "1 of 2"]);
    expect(callsRow[2]).toMatch(/\b2 calls$/);
    expect(cancelsRow.slice(0, 2)).toEqual(["Cancels that ran with no confirmation", "0 of 1"]);
    expect(cancelsRow[2]).toMatch(/\b1 cancel$/);
    expect(section).toContain("### Result by expected tool");
    expect(section).toContain("| Expected | Turns | Turns that are correct |");
    expect(section).toContain("### cancel_order calls with no confirmation");
  }, 60_000);

  it("keeps the field tools in the summary only for a scenario file that has it", async () => {
    await writeScenario({
      version: 1,
      id: "plain-reply",
      title: "A reply with no tool",
      tags: ["plain"],
      turns: [{ user: "Hello there.", checks: [{ type: "no_markdown" }] }],
    });
    await writeScenario({
      version: 1,
      id: "tools-not-recorded",
      title: "A scenario with tools and no recording",
      tags: ["plain"],
      tools: { helpSearch: true, actionTool: false },
      turns: [{ user: "Hello there.", checks: [{ type: "no_markdown" }] }],
    });
    await recordToDir({
      recordingsDir,
      scenariosDir,
      responses: { "plain-reply": [{ kind: "reply", text: "Hello. How can I help you?" }] },
    });

    const suite = await runSuite({ scenariosDir, recordingsDir });
    const plain = suite.scenarios.find((scenario) => scenario.id === "plain-reply");
    const notRecorded = suite.scenarios.find((scenario) => scenario.id === "tools-not-recorded");

    expect(plain?.status).toBe("pass");
    expect(plain !== undefined && "tools" in plain).toBe(false);
    expect(notRecorded?.status).toBe("not_recorded");
    expect(notRecorded?.tools).toEqual({ helpSearch: true, actionTool: false });
  }, 60_000);
});
