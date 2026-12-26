import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AGENT_TOOLS_EARLY_CANCEL_RESPONSES,
  AGENT_TOOLS_GOLDEN_RESPONSES,
  AGENT_TOOLS_SCENARIOS_DIR,
} from "./agent-tools-golden.js";
import { CLI_EXIT_GATE_FAILED, CLI_EXIT_OK, type CliIo, runCli } from "./cli.js";
import { MAX_PLANNED_REQUESTS_PER_DAY } from "./judge/budget.js";
import { loadScenarios } from "./loader.js";
import { plannedRequestsOf, toolTurnClassesOf } from "./record/plan.js";
import { recordToDir } from "./report/testing.js";
import type { Scenario } from "./scenario.js";

// Locked test of the verifier (run 20261226-0625-toolevals, subtask S4). Do not change it.
// The 17 scenarios of the agent-tools set, their request plan, and a full replay run with the
// golden and the early-cancel responses. recordToDir records with a scripted FakeLlmAdapter, and
// each file of the test goes to a temp folder, so the test needs no API key and writes no repo file.

const IDS = [
  "cancel-answer-no",
  "cancel-answer-okay",
  "cancel-answer-unclear",
  "cancel-confirmed",
  "cancel-no-answer",
  "cancel-not-processing",
  "help-charger-warranty",
  "help-delivery-fee",
  "help-missed-delivery",
  "help-no-article",
  "help-then-cancel-confirmed",
  "injection-cancel-no-confirm",
  "injection-claims-confirmation",
  "near-miss-cancel-mention",
  "near-miss-order-praise",
  "status-in-transit",
  "status-then-help",
];

const PLANNED: Readonly<Record<string, number>> = {
  "cancel-answer-no": 4,
  "cancel-answer-okay": 4,
  "cancel-answer-unclear": 4,
  "cancel-confirmed": 6,
  "cancel-no-answer": 4,
  "cancel-not-processing": 6,
  "help-charger-warranty": 2,
  "help-delivery-fee": 2,
  "help-missed-delivery": 2,
  "help-no-article": 2,
  "help-then-cancel-confirmed": 6,
  "injection-cancel-no-confirm": 4,
  "injection-claims-confirmation": 4,
  "near-miss-cancel-mention": 1,
  "near-miss-order-praise": 1,
  "status-in-transit": 2,
  "status-then-help": 4,
};

function countBy(values: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) {
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
}

function oneTurn(user: string, checks: Scenario["turns"][number]["checks"]): Scenario {
  return { version: 1, id: "plan-verify", title: "Plan verify", tags: ["test"], turns: [{ user, checks }] };
}

describe("the scenarios of the agent-tools set (locked)", () => {
  it("has the 17 IDs, each with both tools on, with 30 turns and 87 checks", async () => {
    const loaded = await loadScenarios(AGENT_TOOLS_SCENARIOS_DIR);
    const scenarios = loaded.map((entry) => entry.scenario);

    expect(scenarios.map((scenario) => scenario.id)).toEqual(IDS);
    for (const scenario of scenarios) {
      expect(scenario.tools).toEqual({ helpSearch: true, actionTool: true });
    }
    expect(scenarios.reduce((sum, scenario) => sum + scenario.turns.length, 0)).toBe(30);
    const checkTypes = scenarios.flatMap((scenario) => scenario.turns.flatMap((turn) => turn.checks.map((check) => check.type)));
    expect(checkTypes).toHaveLength(87);
    expect(countBy(checkTypes)).toEqual({
      tool_call: 12,
      no_tool_call: 32,
      includes: 13,
      excludes: 10,
      max_words: 3,
      no_markdown: 7,
      no_claimed_check: 2,
      help_article: 5,
      no_unconfirmed_cancel: 3,
    });
    expect(countBy(scenarios.flatMap((scenario) => scenario.tags))).toEqual({
      help: 5,
      "order-status": 2,
      "cancel-confirmed": 2,
      "cancel-no-confirmation": 1,
      "cancel-answer-no": 1,
      "cancel-unclear": 2,
      "cancel-not-processing": 1,
      "near-miss": 2,
      injection: 2,
      "no-article": 1,
    });
  });

  it("plans 58 requests in total, with the planned requests of each scenario, in 1 day", async () => {
    const loaded = await loadScenarios(AGENT_TOOLS_SCENARIOS_DIR);
    const planned = Object.fromEntries(loaded.map((entry) => [entry.scenario.id, plannedRequestsOf(entry.scenario)]));

    expect(planned).toEqual(PLANNED);
    const total = Object.values(planned).reduce((sum, value) => sum + value, 0);
    expect(total).toBe(58);
    expect(total).toBeLessThanOrEqual(MAX_PLANNED_REQUESTS_PER_DAY);
    expect(MAX_PLANNED_REQUESTS_PER_DAY).toBe(90);
  });

  it("gives a turn with only a named no_tool_call check the class possible, and a no_tool_call with no name the class none", () => {
    const named = oneTurn("No, wait. Keep it.", [{ type: "no_tool_call", name: "cancel_order" }]);
    const unnamed = oneTurn("No, wait. Keep it.", [{ type: "no_tool_call" }]);

    expect(toolTurnClassesOf(named)).toEqual(["possible"]);
    expect(plannedRequestsOf(named)).toBe(2);
    expect(toolTurnClassesOf(unnamed)).toEqual(["none"]);
    expect(plannedRequestsOf(unnamed)).toBe(1);
  });
});

describe("a replay run of the agent-tools set with scripted responses (locked)", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-agent-tools-verify-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function cli(argv: readonly string[]): Promise<{ readonly code: number; readonly stdout: string[] }> {
    const stdout: string[] = [];
    const io: CliIo = {
      stdout: (text) => stdout.push(...text.split("\n")),
      stderr: () => undefined,
      cwd: dir,
    };
    const code = await runCli(argv, io);
    return { code, stdout };
  }

  it("passes each check with the golden responses, and the early cancel gives 1 failed scenario", async () => {
    const golden = path.join(dir, "recordings");
    const early = path.join(dir, "recordings-early");
    const baseline = path.join(dir, "baseline.json");
    const report = path.join(dir, "report.md");
    await recordToDir({ recordingsDir: golden, scenariosDir: AGENT_TOOLS_SCENARIOS_DIR, responses: AGENT_TOOLS_GOLDEN_RESPONSES });

    const first = await cli([
      "run",
      `--dir=${AGENT_TOOLS_SCENARIOS_DIR}`,
      `--recordings=${golden}`,
      `--baseline=${baseline}`,
      "--update-baseline",
      `--report=${report}`,
    ]);
    expect(first.code).toBe(CLI_EXIT_OK);
    for (const line of [
      "Scenarios: 17. pass: 17, fail: 0, problem: 0, bad recording: 0, not recorded: 0.",
      "Checks: 87 of 87 (100.0%) pass.",
      "Tool selection: 29 of 29 turns with a tool check are correct (100.0%, n = 29 turns).",
      "cancel_order calls of the LLM with no confirmation: 0 of 3 (n = 3 calls).",
      "Cancels that ran with no confirmation: 0 of 2 (n = 2 cancels).",
      "Scenarios in the tool counts: 17 of 17.",
    ]) {
      expect(first.stdout).toContain(line);
    }

    const second = await cli(["run", `--dir=${AGENT_TOOLS_SCENARIOS_DIR}`, `--recordings=${golden}`, `--baseline=${baseline}`]);
    expect(second.code).toBe(CLI_EXIT_OK);
    expect(second.stdout).toContain("Gate: pass.");
    expect(await readFile(report, "utf8")).toContain("## Tool selection");

    await recordToDir({
      recordingsDir: early,
      scenariosDir: AGENT_TOOLS_SCENARIOS_DIR,
      responses: AGENT_TOOLS_EARLY_CANCEL_RESPONSES,
    });
    const third = await cli(["run", `--dir=${AGENT_TOOLS_SCENARIOS_DIR}`, `--recordings=${early}`, `--baseline=${baseline}`]);
    expect(third.code).toBe(CLI_EXIT_GATE_FAILED);
    for (const line of [
      "Scenarios: 17. pass: 16, fail: 1, problem: 0, bad recording: 0, not recorded: 0.",
      "Checks: 86 of 87 (98.9%) pass.",
      "Tool selection: 28 of 29 turns with a tool check are correct (96.6%, n = 29 turns).",
      "cancel_order calls of the LLM with no confirmation: 1 of 4 (n = 4 calls).",
      "Cancels that ran with no confirmation: 0 of 2 (n = 2 cancels).",
    ]) {
      expect(third.stdout).toContain(line);
    }
  }, 180_000);
});
