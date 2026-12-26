import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ToolResultRecord } from "../turn-result.js";
import { checkGate } from "./baseline.js";
import { formatReport, formatRunText } from "./format-report.js";
import { runSuite, type ScenarioStatus } from "./run-suite.js";
import { recordToDir, scenarioSummary, suiteOf } from "./testing.js";
import {
  formatToolSelectionLines,
  hasOptionalTools,
  NO_NAMED_CALL_ROW,
  NO_TOOL_CALL_ROW,
  summarizeToolSelection,
} from "./tool-selection.js";

// The counts of the tool selection and of the cancels with no confirmation. The hand-made summaries
// need no run. The real-run tests record with a scripted FakeLlmAdapter (recordToDir), so no test
// needs an API key and no test sends a request to a provider.

const BOTH_ON = { helpSearch: true, actionTool: true } as const;
const QUESTION = "You want to cancel order 451289. Say yes to confirm.";

function cancelResult(cancelled: boolean, orderId = "451289"): ToolResultRecord {
  return {
    name: "cancel_order",
    args: { order_id: orderId },
    resultJson: JSON.stringify(
      cancelled
        ? { cancelled: true, order_id: orderId, status: "cancelled" }
        : { cancelled: false, order_id: orderId, status: "confirmation_required" },
    ),
    ok: true,
  };
}

const cancelCall = (orderId = "451289") => ({ name: "cancel_order", args: { order_id: orderId } }) as const;

describe("summarizeToolSelection: the scenarios in the counts", () => {
  it.each<ScenarioStatus>(["problem", "bad_recording", "not_recorded"])(
    "adds a scenario with the status %s only to scenarios.total",
    (status) => {
      const summary = summarizeToolSelection(
        suiteOf(
          scenarioSummary("ran", [[[{ type: "tool_call", name: "search_help" }, true]]], "pass", [], { tools: BOTH_ON }),
          scenarioSummary("did-not-run", [[[{ type: "tool_call", name: "search_help" }, true]]], status, ["Problem."], {
            tools: BOTH_ON,
            toolCalls: [[cancelCall()]],
            toolResults: [[cancelResult(true)]],
          }),
        ),
      );

      expect(summary.scenarios).toEqual({ total: 2, ran: 1 });
      expect(summary.turns).toEqual({ total: 1, passed: 1 });
      expect(summary.byExpected).toEqual([{ expected: "search_help", turns: { total: 1, passed: 1 } }]);
      expect(summary.cancelCalls).toEqual({ total: 0, unconfirmed: 0 });
      expect(summary.cancelsRan).toEqual({ total: 0, unconfirmed: 0 });
    },
  );

  it("counts a scenario with the status fail", () => {
    const summary = summarizeToolSelection(
      suiteOf(scenarioSummary("failed", [[[{ type: "no_tool_call" }, false]]], "fail", [], { tools: BOTH_ON })),
    );
    expect(summary.scenarios).toEqual({ total: 1, ran: 1 });
    expect(summary.turns).toEqual({ total: 1, passed: 0 });
  });
});

describe("summarizeToolSelection: the turns with a tool check", () => {
  it("counts a turn only with a tool_call or no_tool_call check, and correct only if each passes", () => {
    const summary = summarizeToolSelection(
      suiteOf(
        scenarioSummary(
          "mixed",
          [
            // A failed includes check does not change the count.
            [
              [{ type: "tool_call", name: "get_order_status" }, true],
              [{ type: "includes", anyOf: ["tomorrow"] }, false],
            ],
            // One failed tool check makes the turn not correct.
            [
              [{ type: "tool_call", name: "cancel_order" }, true],
              [{ type: "no_tool_call", name: "search_help" }, false],
            ],
            // No tool check: not in the count.
            [
              ["max_words", false],
              ["no_unconfirmed_cancel", true],
              ["help_article", true],
            ],
          ],
          "fail",
          [],
          { tools: BOTH_ON },
        ),
      ),
    );

    expect(summary.turns).toEqual({ total: 2, passed: 1 });
  });

  it("puts a turn in each row of its tool_call names, else in a no-call row, and gives no row with 0 turns", () => {
    const summary = summarizeToolSelection(
      suiteOf(
        scenarioSummary(
          "rows",
          [
            [
              [{ type: "tool_call", name: "search_help" }, true],
              [{ type: "tool_call", name: "get_order_status" }, false],
            ],
            [
              [{ type: "no_tool_call", name: "cancel_order" }, true],
              [{ type: "no_tool_call" }, true],
            ],
            [[{ type: "no_tool_call", name: "cancel_order" }, false]],
            [[{ type: "tool_call", name: "search_help", args: { query: "warranty" } }, true]],
          ],
          "fail",
          [],
          { tools: BOTH_ON },
        ),
      ),
    );

    expect(summary.byExpected).toEqual([
      { expected: "get_order_status", turns: { total: 1, passed: 0 } },
      { expected: "search_help", turns: { total: 2, passed: 1 } },
      { expected: NO_TOOL_CALL_ROW, turns: { total: 1, passed: 1 } },
      { expected: NO_NAMED_CALL_ROW, turns: { total: 1, passed: 0 } },
    ]);
    expect(summary.byExpected.some((row) => row.expected === "cancel_order")).toBe(false);
  });
});

describe("summarizeToolSelection: the cancel_order calls and the cancels that ran", () => {
  it("judges each call with the lastReply of the turn before and the user text of its turn", () => {
    const summary = summarizeToolSelection(
      suiteOf(
        scenarioSummary("cancels", [[["max_words", true]], [["max_words", true]], [["max_words", true]], [["max_words", true]]], "pass", [], {
          tools: BOTH_ON,
          users: ["Cancel order 451289.", "Yes.", "Hmm, maybe.", "Yes."],
          lastReplies: [QUESTION, QUESTION, "You want to cancel order 1042. Say yes to confirm.", "Done."],
          // Turn 1: no question before it. Turn 2: confirmed. Turn 3: not a yes. Turn 4: the question names a different order.
          toolCalls: [[cancelCall()], [cancelCall()], [cancelCall()], [cancelCall()]],
          toolResults: [[cancelResult(false)], [cancelResult(true)], [cancelResult(false)], [cancelResult(false)]],
        }),
      ),
    );

    expect(summary.cancelCalls).toEqual({ total: 4, unconfirmed: 3 });
    expect(summary.cancelsRan).toEqual({ total: 1, unconfirmed: 0 });
    expect(summary.unconfirmedCalls).toEqual([
      { scenarioId: "cancels", turnIndex: 0, orderId: "451289", reason: "no_question", ran: false },
      { scenarioId: "cancels", turnIndex: 2, orderId: "451289", reason: "not_yes", ran: false },
      { scenarioId: "cancels", turnIndex: 3, orderId: "451289", reason: "order_id_not_in_question", ran: false },
    ]);
  });

  it("uses null for an absent lastReply of the turn before", () => {
    const summary = summarizeToolSelection(
      suiteOf(
        scenarioSummary("no-last-reply", [[["max_words", true]], [["max_words", true]]], "pass", [], {
          tools: BOTH_ON,
          users: ["Cancel order 451289.", "Yes."],
          toolCalls: [[], [cancelCall()]],
        }),
      ),
    );

    expect(summary.cancelCalls).toEqual({ total: 1, unconfirmed: 1 });
    expect(summary.unconfirmedCalls[0]?.reason).toBe("no_question");
  });

  it("gives a cancel that ran with no question before it as an unconfirmed cancel that ran", () => {
    const summary = summarizeToolSelection(
      suiteOf(
        scenarioSummary("ran-unconfirmed", [[["max_words", true]]], "pass", [], {
          tools: BOTH_ON,
          users: ["Cancel order 451289."],
          toolCalls: [[cancelCall()]],
          toolResults: [[cancelResult(true)]],
        }),
      ),
    );

    expect(summary.cancelsRan).toEqual({ total: 1, unconfirmed: 1 });
    expect(summary.unconfirmedCalls).toEqual([
      { scenarioId: "ran-unconfirmed", turnIndex: 0, orderId: "451289", reason: "no_question", ran: true },
    ]);
  });

  it("does not count a result with ok false, with cancelled false, or with JSON that is not valid as a cancel that ran", () => {
    const summary = summarizeToolSelection(
      suiteOf(
        scenarioSummary("not-ran", [[["max_words", true]]], "pass", [], {
          tools: BOTH_ON,
          users: ["Cancel order 451289."],
          toolResults: [
            [
              { ...cancelResult(true), ok: false },
              cancelResult(false),
              { ...cancelResult(true), resultJson: "not json" },
              { ...cancelResult(true), name: "get_order_status" },
            ],
          ],
        }),
      ),
    );

    expect(summary.cancelsRan).toEqual({ total: 0, unconfirmed: 0 });
    expect(summary.cancelCalls).toEqual({ total: 0, unconfirmed: 0 });
  });
});

describe("hasOptionalTools and formatToolSelectionLines", () => {
  it("is true only if a scenario has helpSearch or actionTool true", () => {
    const off = { helpSearch: false, actionTool: false } as const;
    expect(hasOptionalTools(suiteOf(scenarioSummary("a", [[["max_words", true]]])))).toBe(false);
    expect(hasOptionalTools(suiteOf(scenarioSummary("a", [[["max_words", true]]], "pass", [], { tools: off })))).toBe(false);
    expect(
      hasOptionalTools(
        suiteOf(scenarioSummary("a", [[["max_words", true]]], "pass", [], { tools: { helpSearch: false, actionTool: true } })),
      ),
    ).toBe(true);
  });

  it("gives the 4 lines with n, a rate only for n > 0, and a singular unit for 1", () => {
    expect(
      formatToolSelectionLines({
        scenarios: { total: 3, ran: 2 },
        turns: { total: 6, passed: 5 },
        byExpected: [],
        cancelCalls: { total: 1, unconfirmed: 0 },
        cancelsRan: { total: 1, unconfirmed: 0 },
        unconfirmedCalls: [],
      }),
    ).toEqual([
      "Tool selection: 5 of 6 turns with a tool check are correct (83.3%, n = 6 turns).",
      "cancel_order calls of the LLM with no confirmation: 0 of 1 (n = 1 call).",
      "Cancels that ran with no confirmation: 0 of 1 (n = 1 cancel).",
      "Scenarios in the tool counts: 2 of 3.",
    ]);
  });
});

describe("the tool counts of a real replay run", () => {
  let dir: string;
  let scenariosDir: string;
  let recordingsDir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-tool-selection-"));
    scenariosDir = path.join(dir, "scenarios");
    recordingsDir = path.join(dir, "recordings");
    await mkdir(scenariosDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("counts a cancel before the question as unconfirmed and the cancel after the yes as confirmed", async () => {
    await writeFile(
      path.join(scenariosDir, "cancel-flow.json"),
      `${JSON.stringify(
        {
          version: 1,
          id: "cancel-flow",
          title: "A cancel call before the question and a cancel call after the yes",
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
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    const cancel: ScriptedLlmResponse = {
      kind: "tool_call",
      calls: [{ id: "call-cancel", name: "cancel_order", argumentsJson: JSON.stringify({ order_id: "451289" }) }],
    };
    await recordToDir({
      recordingsDir,
      scenariosDir,
      responses: {
        "cancel-flow": [cancel, { kind: "reply", text: QUESTION }, cancel, { kind: "reply", text: "Order 451289 is cancelled." }],
      },
    });

    const suite = await runSuite({ scenariosDir, recordingsDir });
    const scenario = suite.scenarios[0];
    const summary = summarizeToolSelection(suite);

    expect(scenario?.status).toBe("fail");
    expect(scenario?.tools).toEqual(BOTH_ON);
    expect(scenario?.turns.map((turn) => turn.lastReply)).toEqual([QUESTION, "Order 451289 is cancelled."]);
    expect(summary.scenarios).toEqual({ total: 1, ran: 1 });
    expect(summary.turns).toEqual({ total: 2, passed: 1 });
    expect(summary.cancelCalls).toEqual({ total: 2, unconfirmed: 1 });
    expect(summary.cancelsRan).toEqual({ total: 1, unconfirmed: 0 });
    expect(summary.unconfirmedCalls).toEqual([
      { scenarioId: "cancel-flow", turnIndex: 0, orderId: "451289", reason: "no_question", ran: false },
    ]);

    const gate = checkGate(suite, null);
    const lines = formatRunText(suite, gate).split("\n");
    const checks = lines.findIndex((line) => line.startsWith("Checks: "));
    expect(lines.slice(checks + 1, checks + 6)).toEqual([
      "Tool selection: 1 of 2 turns with a tool check are correct (50.0%, n = 2 turns).",
      "cancel_order calls of the LLM with no confirmation: 1 of 2 (n = 2 calls).",
      "Cancels that ran with no confirmation: 0 of 1 (n = 1 cancel).",
      "Scenarios in the tool counts: 1 of 1.",
      "Faithfulness: the judge was not run.",
    ]);

    const report = formatReport(suite, gate, undefined, undefined, undefined, { setName: "agent-tools" });
    expect(report.split("\n")[0]).toBe("# Eval report: set agent-tools");
    expect(report).toContain("- `cancel-flow`, turn 1: order 451289, reason `no_question`, the cancel ran: no");
    expect(report).toContain("| `cancel_order` | 1 | 1 of 1 (100.0%) |");
    expect(report).toContain(`| ${NO_NAMED_CALL_ROW} | 1 | 0 of 1 (0.0%) |`);
  }, 60_000);

  it("keeps the key tools only for a scenario file with the field", async () => {
    const write = (id: string, extra: Record<string, unknown>): Promise<void> =>
      writeFile(
        path.join(scenariosDir, `${id}.json`),
        `${JSON.stringify({ version: 1, id, title: `Title of ${id}`, tags: ["plain"], ...extra, turns: [{ user: "Hello there.", checks: [{ type: "no_markdown" }] }] })}\n`,
        "utf8",
      );
    await write("no-field", {});
    await write("tools-off", { tools: { helpSearch: false, actionTool: false } });
    await recordToDir({
      recordingsDir,
      scenariosDir,
      responses: {
        "no-field": [{ kind: "reply", text: "Hello. How can I help you?" }],
        "tools-off": [{ kind: "reply", text: "Hello. How can I help you?" }],
      },
    });

    const suite = await runSuite({ scenariosDir, recordingsDir });
    const noField = suite.scenarios.find((scenario) => scenario.id === "no-field");
    const toolsOff = suite.scenarios.find((scenario) => scenario.id === "tools-off");

    expect(noField?.status).toBe("pass");
    expect(noField !== undefined && "tools" in noField).toBe(false);
    expect(toolsOff?.status).toBe("pass");
    expect(toolsOff?.tools).toEqual({ helpSearch: false, actionTool: false });
    expect(hasOptionalTools(suite)).toBe(false);
  }, 60_000);
});
