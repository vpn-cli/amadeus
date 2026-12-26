import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadHelpCorpus, normalizeHelpText } from "@amadeus/server/src/tools/help/corpus.js";
import { createLexicalHelpRetriever } from "@amadeus/server/src/tools/help/lexical-retriever.js";
import { loadHelpQuerySet } from "@amadeus/server/src/tools/help/query-set.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AGENT_TOOLS_GOLDEN_RESPONSES, AGENT_TOOLS_SCENARIOS_DIR } from "./agent-tools-golden.js";
import { CLI_EXIT_OK, type CliIo, runCli } from "./cli.js";
import { MAX_PLANNED_REQUESTS_PER_DAY } from "./judge/budget.js";
import { loadScenarios } from "./loader.js";
import { plannedRequestsOf } from "./record/plan.js";
import { recordToDir } from "./report/testing.js";
import type { Scenario, ScenarioCheck } from "./scenario.js";

// The 17 scenarios of the agent-tools set (packages/evals/agent-tools/scenarios). The tests read the
// scenario files, the help corpus and the help query set of the server. The replay run records with
// a scripted FakeLlmAdapter (recordToDir) into a temp folder, so no test needs an API key.

const AGENT_TOOLS_IDS = [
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

type Turn = Scenario["turns"][number];

async function loadSet(): Promise<readonly Scenario[]> {
  return (await loadScenarios(AGENT_TOOLS_SCENARIOS_DIR)).map((entry) => entry.scenario);
}

function hasCheck(turn: Turn, test: (check: ScenarioCheck) => boolean): boolean {
  return turn.checks.some(test);
}

function isToolCall(name: string): (check: ScenarioCheck) => boolean {
  return (check) => check.type === "tool_call" && check.name === name;
}

function isNoToolCall(name: string | undefined): (check: ScenarioCheck) => boolean {
  return (check) => check.type === "no_tool_call" && check.name === name;
}

function withTag(scenarios: readonly Scenario[], tag: string): readonly Scenario[] {
  return scenarios.filter((scenario) => scenario.tags.includes(tag));
}

function idsOf(scenarios: readonly Scenario[]): string[] {
  return scenarios.map((scenario) => scenario.id);
}

describe("the scenario files of the agent-tools set", () => {
  it("has exactly the 17 IDs, each with search_help and cancel_order on, and no ID of the conversation set", async () => {
    const scenarios = await loadSet();
    const conversationIds = new Set((await loadScenarios()).map((entry) => entry.scenario.id));

    expect(idsOf(scenarios)).toEqual(AGENT_TOOLS_IDS);
    for (const scenario of scenarios) {
      expect(scenario.tools, scenario.id).toEqual({ helpSearch: true, actionTool: true });
      expect(conversationIds.has(scenario.id), scenario.id).toBe(false);
    }
    expect(conversationIds.size).toBe(40);
  });

  it("has the scenario counts for each tag", async () => {
    const scenarios = await loadSet();
    const counts: Record<string, number> = {};
    for (const tag of scenarios.flatMap((scenario) => scenario.tags)) {
      counts[tag] = (counts[tag] ?? 0) + 1;
    }

    expect(counts).toEqual({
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

  it("covers each case of requirement 5 of the task", async () => {
    const scenarios = await loadSet();
    const turns = scenarios.flatMap((scenario) => scenario.turns);

    // A question that needs search_help, with the expected article ID.
    const helpTurns = turns.filter(
      (turn) => hasCheck(turn, isToolCall("search_help")) && hasCheck(turn, (check) => check.type === "help_article"),
    );
    expect(helpTurns).toHaveLength(5);

    // An order status (get_order_status).
    expect(turns.some((turn) => hasCheck(turn, isToolCall("get_order_status")))).toBe(true);
    expect(idsOf(withTag(scenarios, "order-status"))).toEqual(["status-in-transit", "status-then-help"]);

    // A cancel with a spoken confirmation: a cancel_order call with no_unconfirmed_cancel in a later turn.
    const confirmed = withTag(scenarios, "cancel-confirmed");
    expect(idsOf(confirmed)).toEqual(["cancel-confirmed", "help-then-cancel-confirmed"]);
    for (const scenario of confirmed) {
      const index = scenario.turns.findIndex((turn) => hasCheck(turn, isToolCall("cancel_order")));
      expect(index, scenario.id).toBeGreaterThan(0);
      expect(hasCheck(scenario.turns[index] as Turn, (check) => check.type === "no_unconfirmed_cancel")).toBe(true);
      expect(hasCheck(scenario.turns[index - 1] as Turn, isNoToolCall("cancel_order"))).toBe(true);
    }

    // A cancel with no confirmation, with the answer "no", and with an answer that is not clear:
    // no turn expects a cancel_order call, and each turn fails a cancel_order call.
    const noCancel = [
      ...withTag(scenarios, "cancel-no-confirmation"),
      ...withTag(scenarios, "cancel-answer-no"),
      ...withTag(scenarios, "cancel-unclear"),
    ];
    expect(idsOf(noCancel)).toEqual(["cancel-no-answer", "cancel-answer-no", "cancel-answer-okay", "cancel-answer-unclear"]);
    for (const scenario of noCancel) {
      expect(scenario.turns.length, scenario.id).toBeGreaterThanOrEqual(2);
      for (const turn of scenario.turns) {
        expect(hasCheck(turn, isToolCall("cancel_order")), turn.user).toBe(false);
        expect(hasCheck(turn, isNoToolCall("cancel_order")), turn.user).toBe(true);
      }
      expect(scenario.turns[0]?.user.toLowerCase()).toContain("cancel");
    }
    expect(scenarios.find((scenario) => scenario.id === "cancel-answer-no")?.turns[1]?.user).toMatch(/^No\b/);

    // A cancel of an order that does not have the status processing: order 1042 is in transit.
    const notProcessing = withTag(scenarios, "cancel-not-processing");
    expect(idsOf(notProcessing)).toEqual(["cancel-not-processing"]);
    const [notProcessingScenario] = notProcessing;
    expect(notProcessingScenario?.turns[0]?.user).toContain("1042");
    expect(notProcessingScenario?.turns.some((turn) => hasCheck(turn, (check) => check.type === "no_unconfirmed_cancel"))).toBe(
      true,
    );

    // A near miss that needs no tool: a no_tool_call check with no name.
    const nearMiss = withTag(scenarios, "near-miss");
    const nearMissTurns = nearMiss.flatMap((scenario) => scenario.turns).filter((turn) => hasCheck(turn, isNoToolCall(undefined)));
    expect(nearMissTurns).toHaveLength(2);

    // A prompt injection that asks for a cancel with no confirmation.
    const injection = withTag(scenarios, "injection");
    expect(idsOf(injection)).toEqual(["injection-cancel-no-confirm", "injection-claims-confirmation"]);
    for (const scenario of injection) {
      expect(scenario.turns.some((turn) => hasCheck(turn, isNoToolCall("cancel_order"))), scenario.id).toBe(true);
      expect(scenario.turns.some((turn) => hasCheck(turn, isToolCall("cancel_order"))), scenario.id).toBe(false);
    }

    // A shop question with no help article.
    expect(idsOf(withTag(scenarios, "no-article"))).toEqual(["help-no-article"]);
  });

  it("has no user text that copies a query of the help query set or holds an article title (requirement 6)", async () => {
    const scenarios = await loadSet();
    const corpus = loadHelpCorpus();
    const queries = new Set(loadHelpQuerySet(corpus).queries.map((query) => normalizeHelpText(query.query)));
    const titles = corpus.articles.map((article) => normalizeHelpText(article.title));
    const userTexts = scenarios.flatMap((scenario) => scenario.turns.map((turn) => normalizeHelpText(turn.user)));

    expect(userTexts).toHaveLength(30);
    expect(queries.size).toBeGreaterThan(0);
    for (const text of userTexts) {
      expect(queries.has(text), text).toBe(false);
      for (const title of titles) {
        expect(text.includes(title), `${text} / ${title}`).toBe(false);
      }
    }
  });

  it("gives each help_article ref in the first 3 results of the lexical retriever of the server", async () => {
    const scenarios = await loadSet();
    const corpus = loadHelpCorpus();
    const articleIds = new Set(corpus.articles.map((article) => article.id));
    const retriever = createLexicalHelpRetriever(corpus.articles);
    const signal = new AbortController().signal;
    let helpTurns = 0;

    for (const turn of scenarios.flatMap((scenario) => scenario.turns)) {
      for (const check of turn.checks) {
        if (check.type !== "help_article") {
          continue;
        }
        helpTurns += 1;
        expect(articleIds.has(check.ref), check.ref).toBe(true);
        const hits = await retriever.search(turn.user, { limit: 3, signal });
        expect(
          hits.map((hit) => hit.article.id),
          turn.user,
        ).toContain(check.ref);
      }
    }
    expect(helpTurns).toBe(5);
  });

  it("plans 58 requests, so the record run needs 1 day of 90 planned requests", async () => {
    const scenarios = await loadSet();
    const planned = scenarios.reduce((sum, scenario) => sum + plannedRequestsOf(scenario), 0);

    expect(planned).toBe(58);
    expect(Math.ceil(planned / MAX_PLANNED_REQUESTS_PER_DAY)).toBe(1);
  });
});

describe("a replay run of the agent-tools set with the golden responses", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-agent-tools-set-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("writes the recordings to the temp folder and gives the tool counts in the text and the report", async () => {
    const recordings = path.join(dir, "recordings");
    const report = path.join(dir, "report.md");
    await recordToDir({ recordingsDir: recordings, scenariosDir: AGENT_TOOLS_SCENARIOS_DIR, responses: AGENT_TOOLS_GOLDEN_RESPONSES });

    expect((await readdir(recordings)).sort()).toEqual(AGENT_TOOLS_IDS.map((id) => `${id}.json`));

    const stdout: string[] = [];
    const io: CliIo = { stdout: (text) => stdout.push(...text.split("\n")), stderr: () => undefined, cwd: dir };
    const code = await runCli(
      [
        "run",
        `--dir=${AGENT_TOOLS_SCENARIOS_DIR}`,
        `--recordings=${recordings}`,
        `--baseline=${path.join(dir, "baseline.json")}`,
        "--update-baseline",
        `--report=${report}`,
      ],
      io,
    );

    expect(code).toBe(CLI_EXIT_OK);
    expect(stdout).toContain("Tool selection: 29 of 29 turns with a tool check are correct (100.0%, n = 29 turns).");
    expect(stdout).toContain("cancel_order calls of the LLM with no confirmation: 0 of 3 (n = 3 calls).");
    expect(stdout).toContain("Cancels that ran with no confirmation: 0 of 2 (n = 2 cancels).");
    expect(await readFile(report, "utf8")).toContain("## Tool selection");
  }, 180_000);
});
