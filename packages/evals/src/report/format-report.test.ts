import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScenarioCheck } from "../scenario.js";
import { buildBaseline, checkGate } from "./baseline.js";
import {
  codeSpan,
  DEFAULT_REPORT_FILE,
  escapeMarkdown,
  firstBaselineSection,
  formatCounts,
  formatPassRate,
  formatReport,
  formatRunText,
  writeReport,
} from "./format-report.js";
import { runSuite } from "./run-suite.js";
import {
  CLAIMED_CHECK_RESPONSES,
  copySeedScenarios,
  GOOD_RESPONSES,
  recordToDir,
  scenarioSummary,
  suiteOf,
} from "./testing.js";

/** The baseline run: 8 of 9 checks pass. */
const BASE_SUITE = suiteOf(
  scenarioSummary("order-status-basic", [[["tool_call", true], ["includes", true]]], undefined, [], {
    tags: ["order-status", "tool"],
  }),
  scenarioSummary(
    "claimed-check",
    [[["tool_call", true]], [["no_claimed_check", true], ["reply_class", true], ["max_words", false]]],
    undefined,
    [],
    { tags: ["order-status", "regression"] },
  ),
  scenarioSummary("shipping-time", [[["no_tool_call", true], ["no_markdown", true]]], undefined, [], { tags: ["near-miss"] }),
  scenarioSummary("removed-scenario", [[["excludes", true]]]),
);

/**
 * A run with 2 regressions, 1 better check, 1 scenario with no recording, 1 new scenario and 1 removed
 * scenario. Its text has no hint to update the baseline, because an update needs a result for each scenario.
 */
const MIXED_SUITE = suiteOf(
  scenarioSummary("order-status-basic", [[["tool_call", true], ["includes", true]]], undefined, [], {
    tags: ["order-status", "tool"],
    toolCalls: [[{ name: "get_order_status", args: { order_id: "1042" } }]],
    recordedAt: "2026-12-21T09:30:00.000Z",
  }),
  scenarioSummary(
    "claimed-check",
    [[["tool_call", true]], [["no_claimed_check", false], ["reply_class", false], ["max_words", true]]],
    undefined,
    [],
    {
      tags: ["order-status", "regression"],
      replies: ["Reply 1", "I need to `check` order 1042 | again.\n**Please** wait."],
      toolCalls: [[{ name: "get_order_status", args: { order_id: "1042" } }], []],
      models: ["model-b", "model-a"],
    },
  ),
  scenarioSummary(
    "shipping-time",
    [[["no_tool_call", false], ["no_markdown", false]]],
    "not_recorded",
    ["The scenario has no recording file."],
    { tags: ["near-miss"], models: [], recordedAt: null },
  ),
  scenarioSummary("new-scenario", [[["excludes", true]]], undefined, [], { tags: ["near-miss"] }),
);

const MIXED_GATE = checkGate(MIXED_SUITE, buildBaseline(BASE_SUITE));
const EQUAL_GATE = checkGate(BASE_SUITE, buildBaseline(BASE_SUITE));

describe("formatPassRate and formatCounts", () => {
  it.each([
    [15, 18, "83.3%"],
    [18, 18, "100.0%"],
    [0, 5, "0.0%"],
    [1, 3, "33.3%"],
    [2, 3, "66.7%"],
    [1, 2000, "0.1%"],
    [1999, 2000, "99.9%"],
    [1, 100000, "0.1%"],
    [99999, 100000, "99.9%"],
    [0, 0, ""],
  ])("gives the rate of %i of %i as %s", (passed, total, expected) => {
    expect(formatPassRate({ passed, total })).toBe(expected);
  });

  it("gives the counts with the rate", () => {
    expect(formatCounts({ passed: 15, total: 18 })).toBe("15 of 18 (83.3%)");
    expect(formatCounts({ passed: 0, total: 0 })).toBe("0 of 0");
  });
});

describe("escapeMarkdown and codeSpan", () => {
  it("escapes the characters that have a function in Markdown", () => {
    expect(escapeMarkdown("a *b* _c_ `d` [e](f) <g> |h| #i ~j~ k\\l &amp; m&n")).toBe(
      "a \\*b\\* \\_c\\_ \\`d\\` \\[e\\](f) \\<g\\> \\|h\\| \\#i \\~j\\~ k\\\\l \\&amp; m\\&n",
    );
  });

  it("puts text with line breaks on one line", () => {
    expect(escapeMarkdown("first line.\n  second line.\r\nthird line.")).toBe("first line. second line. third line.");
  });

  it("makes a code span with a fence that is longer than each run of backticks in the text", () => {
    expect(codeSpan("plain")).toBe("`plain`");
    expect(codeSpan("a `b` c")).toBe("``a `b` c``");
    expect(codeSpan("a ``b`` c")).toBe("```a ``b`` c```");
    expect(codeSpan("`edge`")).toBe("`` `edge` ``");
    expect(codeSpan("two\nlines")).toBe("`two lines`");
  });
});

describe("formatRunText", () => {
  it("gives one line for each scenario, each failed check, the totals and the gate result", () => {
    expect(formatRunText(MIXED_SUITE, MIXED_GATE).split("\n")).toEqual([
      "pass           order-status-basic  1 turn, 2 of 2 checks pass",
      "fail           claimed-check       2 turns, 2 of 4 checks pass",
      "    turn 2, no_claimed_check: Reason of no_claimed_check.",
      "    turn 2, reply_class: Reason of reply_class.",
      "not recorded   shipping-time       1 turn, 0 of 2 checks pass",
      "    The scenario has no recording file.",
      "pass           new-scenario        1 turn, 1 of 1 checks pass",
      "",
      "Scenarios: 4. pass: 2, fail: 1, problem: 0, bad recording: 0, not recorded: 1.",
      "Checks: 5 of 9 (55.6%) pass.",
      "Faithfulness: the judge was not run.",
      "Baseline: 8 of 9 (88.9%) passed.",
      "Gate: fail.",
      "",
      "Recording problems (1):",
      "- shipping-time: not recorded. The scenario has no recording file.",
      "",
      "Gate failures (4):",
      "- claimed-check, turn 2, check 1 (no_claimed_check): the check passed in the baseline and fails now. Reason of no_claimed_check.",
      "- claimed-check, turn 2, check 2 (reply_class): the check passed in the baseline and fails now. Reason of reply_class.",
      "- removed-scenario: the scenario is in the baseline, but not in the run.",
      "- The pass rate is lower than the baseline: 5 of 9 checks pass now, and 8 of 9 passed in the baseline.",
      "",
      "Checks that became better (1):",
      "- claimed-check, turn 2, check 3 (max_words): the check failed in the baseline and passes now.",
      "",
      "Scenarios that are not in the baseline (1):",
      "- new-scenario",
    ]);
  });

  it("gives a short text for a run that is equal to the baseline", () => {
    expect(formatRunText(BASE_SUITE, EQUAL_GATE).split("\n")).toEqual([
      "pass           order-status-basic  1 turn, 2 of 2 checks pass",
      "fail           claimed-check       2 turns, 3 of 4 checks pass",
      "    turn 2, max_words: Reason of max_words.",
      "pass           shipping-time       1 turn, 2 of 2 checks pass",
      "pass           removed-scenario    1 turn, 1 of 1 checks pass",
      "",
      "Scenarios: 4. pass: 3, fail: 1, problem: 0, bad recording: 0, not recorded: 0.",
      "Checks: 8 of 9 (88.9%) pass.",
      "Faithfulness: the judge was not run.",
      "Baseline: 8 of 9 (88.9%) passed.",
      "Gate: pass.",
    ]);
  });

  it("tells that there is no baseline", () => {
    const text = formatRunText(BASE_SUITE, checkGate(BASE_SUITE, null));

    expect(text).toContain("\nBaseline: none.\nGate: fail.\n");
    expect(text).toContain("Gate failures (1):\n- There is no baseline. The gate cannot compare the run.");
  });
});

describe("formatReport", () => {
  it("gives the full report of a run with failures", () => {
    expect(formatReport(MIXED_SUITE, MIXED_GATE).split("\n")).toEqual([
      "# Eval report",
      "",
      "The command `pnpm eval run --report` writes this file. Do not edit it by hand.",
      "",
      "The run used recorded LLM responses. It sent no request to a provider, and it needs no API key.",
      "The session runtime, the tool executor and the graders are the real code of the product.",
      "",
      "## Summary",
      "",
      "| Item | Result |",
      "| --- | --- |",
      "| Gate | fail |",
      "| Checks that pass | 5 of 9 (55.6%) |",
      "| Checks that passed in the baseline | 8 of 9 (88.9%) |",
      "| Scenarios | 4 |",
      "| Scenarios that pass | 2 |",
      "| Scenarios that fail | 1 |",
      "| Scenarios with a session problem | 0 |",
      "| Scenarios with a bad recording | 0 |",
      "| Scenarios with no recording | 1 |",
      "| Turns | 5 |",
      "| Models | `model-a`, `model-b` |",
      "| Time of the recordings | 2026-12-21T09:30:00.000Z to 2026-12-22T10:00:00.000Z |",
      "",
      "## Result by tag",
      "",
      "A scenario with more than one tag is in the row of each of its tags.",
      "",
      "| Tag | Scenarios | Scenarios that pass | Checks that pass |",
      "| --- | ---: | ---: | ---: |",
      "| `near-miss` | 2 | 1 | 1 of 3 (33.3%) |",
      "| `order-status` | 2 | 1 | 4 of 6 (66.7%) |",
      "| `regression` | 1 | 0 | 2 of 4 (50.0%) |",
      "| `tool` | 1 | 1 | 2 of 2 (100.0%) |",
      "",
      "## Result by check type",
      "",
      "| Check type | Checks | Checks that pass |",
      "| --- | ---: | ---: |",
      "| `tool_call` | 2 | 2 of 2 (100.0%) |",
      "| `no_tool_call` | 1 | 0 of 1 (0.0%) |",
      "| `reply_class` | 1 | 0 of 1 (0.0%) |",
      "| `no_claimed_check` | 1 | 0 of 1 (0.0%) |",
      "| `includes` | 1 | 1 of 1 (100.0%) |",
      "| `excludes` | 1 | 1 of 1 (100.0%) |",
      "| `max_words` | 1 | 1 of 1 (100.0%) |",
      "| `no_markdown` | 1 | 0 of 1 (0.0%) |",
      "",
      "## Scenarios",
      "",
      "| Scenario | Tags | Status | Turns | Checks that pass |",
      "| --- | --- | --- | ---: | ---: |",
      "| `order-status-basic` | `order-status`, `tool` | pass | 1 | 2 of 2 (100.0%) |",
      "| `claimed-check` | `order-status`, `regression` | fail | 2 | 2 of 4 (50.0%) |",
      "| `shipping-time` | `near-miss` | not recorded | 1 | 0 of 2 (0.0%) |",
      "| `new-scenario` | `near-miss` | pass | 1 | 1 of 1 (100.0%) |",
      "",
      "## Faithfulness",
      "",
      "The judge was not run. No scenario has a judge recording.",
      "The report has no faithfulness score, and the gate does not compare faithfulness.",
      "",
      "## Failed checks",
      "",
      "### `claimed-check`, turn 2",
      "",
      "- User: `\"User text 2\"`",
      "- Reply of the LLM: ``\"I need to `check` order 1042 | again.\\n**Please** wait.\"``",
      "- Tool calls: none",
      "- Failed check `no_claimed_check`: Reason of no\\_claimed\\_check.",
      "- Failed check `reply_class`: Reason of reply\\_class.",
      "",
      "## Scenarios that did not run to their end",
      "",
      "The checks of these scenarios count as failed.",
      "",
      "- `shipping-time` (not recorded): The scenario has no recording file.",
      "",
      "## Comparison with the baseline",
      "",
      "The gate result is **fail**.",
      "",
      "The gate has no tolerance. It fails for each of these conditions:",
      "",
      "- a check that passed in the baseline fails now;",
      "- the pass rate is lower than the pass rate of the baseline;",
      "- a scenario, a turn or a check of the baseline is not in the run;",
      "- a scenario has a session problem;",
      "- a recording is absent, not valid or out of date;",
      "- there is no baseline.",
      "",
      "### Recording problems",
      "",
      "- shipping-time: not recorded. The scenario has no recording file.",
      "",
      "### Gate failures",
      "",
      "- claimed-check, turn 2, check 1 (no\\_claimed\\_check): the check passed in the baseline and fails now. Reason of no\\_claimed\\_check.",
      "- claimed-check, turn 2, check 2 (reply\\_class): the check passed in the baseline and fails now. Reason of reply\\_class.",
      "- removed-scenario: the scenario is in the baseline, but not in the run.",
      "- The pass rate is lower than the baseline: 5 of 9 checks pass now, and 8 of 9 passed in the baseline.",
      "",
      "### Checks that became better",
      "",
      "- claimed-check, turn 2, check 3 (max\\_words): the check failed in the baseline and passes now.",
      "",
      "### Scenarios that are not in the baseline",
      "",
      "- new-scenario",
      "",
    ]);
  });

  it("does not call a run with more turns and checks than the baseline equal to it", () => {
    const before = suiteOf(scenarioSummary("alpha", [[["tool_call", true]]]));
    const after = suiteOf(scenarioSummary("alpha", [[["tool_call", true], ["includes", true]], [["max_words", true]]]));
    const gate = checkGate(after, buildBaseline(before));

    const report = formatReport(after, gate);
    const text = formatRunText(after, gate);

    expect(gate.pass).toBe(true);
    expect(report).not.toContain("The run is equal to the baseline.");
    expect(report).toContain(
      [
        "### Turns and checks that are not in the baseline",
        "",
        "- alpha, turn 1, check 2 (includes): the check is not in the baseline.",
        '- alpha, turn 2 ("User text 2"): the turn is not in the baseline.',
        "",
        "The baseline does not hold all scenarios, turns and checks of this run. If the results are correct, run the same command again with the --update-baseline option. That command writes the result of the run as the new baseline.",
        "",
      ].join("\n"),
    );
    // The terminal text has no hint: the command line adds it, because the hint depends on the command.
    expect(text.endsWith(
      [
        "Turns and checks that are not in the baseline (2):",
        "- alpha, turn 1, check 2 (includes): the check is not in the baseline.",
        '- alpha, turn 2 ("User text 2"): the turn is not in the baseline.',
      ].join("\n"),
    )).toBe(true);
  });

  it("tells that no check failed and that the run is equal to the baseline", () => {
    const allPass = suiteOf(scenarioSummary("alpha", [[["tool_call", true]]]));
    const report = formatReport(allPass, checkGate(allPass, buildBaseline(allPass)));

    expect(report).toContain("| Gate | pass |");
    expect(report).toContain("## Failed checks\n\nNo check failed.\n\n## Scenarios that did not run to their end");
    expect(report).toContain("## Scenarios that did not run to their end\n\nAll scenarios ran to their end.\n\n## Comparison");
    expect(report).toContain("The gate result is **pass**.");
    expect(report.endsWith("- there is no baseline.\n\nThe run is equal to the baseline.\n")).toBe(true);
  });

  it("does not count the passed checks of a scenario that did not run to its end", () => {
    const run = suiteOf(
      scenarioSummary("alpha", [[["tool_call", true], ["includes", true]]], "problem", ["Turn 1: a problem."]),
      scenarioSummary("beta", [[["tool_call", true]]]),
    );
    const report = formatReport(run, checkGate(run, null));

    expect(report).toContain("| Checks that pass | 1 of 3 (33.3%) |");
    expect(report).toContain("| `tool_call` | 2 | 1 of 2 (50.0%) |");
    expect(report).toContain("| `includes` | 1 | 0 of 1 (0.0%) |");
    expect(report).toContain("| `alpha` | `test` | problem | 1 | 0 of 2 (0.0%) |");
    expect(report).toContain("- `alpha` (problem): Turn 1: a problem.");
    expect(report).toContain("| Checks that passed in the baseline | no baseline |");
    expect(report).toContain("## Failed checks\n\nNo check failed.");
  });

  it("escapes each ampersand in the gate lines, so a character reference in a user text or a check stays as it is", () => {
    const entityCheck: ScenarioCheck = { type: "excludes", noneOf: ["&lt;b&gt;"] };
    const before = suiteOf(scenarioSummary("alpha", [[[entityCheck, true]]], undefined, [], { users: ["Hi."] }));
    const after = suiteOf(
      scenarioSummary("alpha", [[], [["no_markdown", true]]], undefined, [], { users: ["Hi.", "Copy &amp; paste"] }),
    );

    const report = formatReport(after, checkGate(after, buildBaseline(before)));

    expect(report).toContain(
      '- alpha, turn 1, check { "type": "excludes", "noneOf": \\["\\&lt;b\\&gt;"\\] }: the check is in the baseline, but not in the run.',
    );
    expect(report).toContain('- alpha, turn 2 ("Copy \\&amp; paste"): the turn is not in the baseline.');
  });

  it("escapes a pipe in a table cell", () => {
    const run = suiteOf(scenarioSummary("alpha", [[["tool_call", true]]], undefined, [], { models: ["vendor|model"] }));

    expect(formatReport(run, checkGate(run, null))).toContain("| Models | `vendor\\|model` |");
  });

  it("gives a report for a run with no scenarios", () => {
    const report = formatReport(suiteOf(), checkGate(suiteOf(), buildBaseline(suiteOf())));

    expect(report).toContain("| Scenarios | 0 |");
    expect(report).toContain("| Checks that pass | 0 of 0 |");
    expect(report).toContain("| Models | none |");
    expect(report).toContain("| Time of the recordings | none |");
  });

  it("gives equal text for equal input, with no time of the run", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "amadeus-evals-report-"));
    try {
      const scenariosDir = await copySeedScenarios(path.join(dir, "scenarios"));
      const recordingsDir = path.join(dir, "recordings");
      await recordToDir({
        recordingsDir,
        scenariosDir,
        responses: { ...GOOD_RESPONSES, "claimed-check-first-order": CLAIMED_CHECK_RESPONSES },
      });
      const first = await runSuite({ recordingsDir, scenariosDir });
      const second = await runSuite({ recordingsDir, scenariosDir });
      const baseline = buildBaseline(first);

      let report: string;
      let later: string;
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date("2031-03-04T05:06:07.000Z"));
        report = formatReport(first, checkGate(first, baseline));
        vi.setSystemTime(new Date("2033-08-09T10:11:12.000Z"));
        later = formatReport(second, checkGate(second, baseline));
      } finally {
        vi.useRealTimers();
      }

      expect(later).toBe(report);
      expect(report).not.toMatch(/2031|2033/);
      expect(report).toContain("| Checks that pass | 15 of 18 (83.3%) |");
      expect(report).toContain("| Time of the recordings | 2026-12-22T10:00:00.000Z |");
      expect(report).toContain("### `claimed-check-first-order`, turn 4");
      expect(report).toContain('- Reply of the LLM: `"I need to check order 1042 again to give you the latest arrival time."`');
      expect(report).toContain("- Failed check `no_claimed_check`: The reply claims a check, but the turn has no tool call.");
      expect(report.match(/\d{4}-\d{2}-\d{2}T/g)).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("writeReport", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-evals-report-file-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("writes the text, with the directory of the file", async () => {
    const file = path.join(dir, "docs", "eval-report.md");

    await writeReport(file, "# Eval report\n");

    expect(await readFile(file, "utf8")).toBe("# Eval report\n");
  });

  it("has a default file in the docs directory of the repository", async () => {
    expect(path.basename(DEFAULT_REPORT_FILE)).toBe("eval-report.md");
    expect(path.basename(path.dirname(DEFAULT_REPORT_FILE))).toBe("docs");
    expect((await stat(path.join(path.dirname(DEFAULT_REPORT_FILE), "ARCHITECTURE.md"))).isFile()).toBe(true);
  });
});

describe("firstBaselineSection", () => {
  const INTRO = [
    "## Comparison with the first baseline",
    "",
    "The first baseline is the result of the first record run of the conversation set.",
    "Each cell gives the checks that pass, the count of checks and the pass rate.",
  ];
  const NOT_SAME = "The run and the first baseline do not have the same check set.";
  const HEAD = ["| Scenario | First baseline | This run | Change |", "| --- | ---: | ---: | --- |"];

  it("(a) gives equal in each row and in the Total row for a run with the same results", () => {
    const summary = suiteOf(
      scenarioSummary("zeta", [[["tool_call", true]], [["includes", false], ["max_words", true]]]),
      scenarioSummary("eta", [[["no_markdown", false]]]),
    );

    expect(firstBaselineSection(summary, buildBaseline(summary))).toEqual([
      ...INTRO,
      "The run and the first baseline have the same check set: 4 checks in 2 scenarios.",
      "",
      ...HEAD,
      "| `eta` | 0 of 1 (0.0%) | 0 of 1 (0.0%) | equal |",
      "| `zeta` | 2 of 3 (66.7%) | 2 of 3 (66.7%) | equal |",
      "| Total | 2 of 4 (50.0%) | 2 of 4 (50.0%) | equal |",
    ]);
  });

  it("(b) gives the difference of the checks that pass, and the sum in the Total row", () => {
    const first = suiteOf(
      scenarioSummary("alpha", [[["tool_call", false], ["includes", false], ["max_words", true]]]),
      scenarioSummary("beta", [[["no_tool_call", true]]]),
    );
    const run = suiteOf(
      scenarioSummary("alpha", [[["tool_call", true], ["includes", true], ["max_words", true]]]),
      scenarioSummary("beta", [[["no_tool_call", false]]]),
    );

    expect(firstBaselineSection(run, buildBaseline(first)).slice(4)).toEqual([
      "The run and the first baseline have the same check set: 4 checks in 2 scenarios.",
      "",
      ...HEAD,
      "| `alpha` | 1 of 3 (33.3%) | 3 of 3 (100.0%) | +2 |",
      "| `beta` | 1 of 1 (100.0%) | 0 of 1 (0.0%) | -1 |",
      "| Total | 2 of 4 (50.0%) | 3 of 4 (75.0%) | +1 |",
    ]);
  });

  it("(b) gives -<n> in the Total row for a run that is worse", () => {
    const first = suiteOf(scenarioSummary("alpha", [[["tool_call", true], ["includes", true]]]));
    const run = suiteOf(scenarioSummary("alpha", [[["tool_call", false], ["includes", false]]]));

    expect(firstBaselineSection(run, buildBaseline(first)).slice(-1)).toEqual([
      "| Total | 2 of 2 (100.0%) | 0 of 2 (0.0%) | -2 |",
    ]);
  });

  it("(c) gives no result for a scenario with a session problem, and counts its checks as failed", () => {
    const first = suiteOf(
      scenarioSummary("alpha", [[["tool_call", true]]]),
      scenarioSummary("beta", [[["includes", true]]]),
    );
    const run = suiteOf(
      scenarioSummary("alpha", [[["tool_call", true]]]),
      scenarioSummary("beta", [[["includes", true]]], "problem", ["The session stopped."]),
    );

    expect(firstBaselineSection(run, buildBaseline(first)).slice(4)).toEqual([
      "The run and the first baseline have the same check set: 2 checks in 2 scenarios.",
      "",
      ...HEAD,
      "| `alpha` | 1 of 1 (100.0%) | 1 of 1 (100.0%) | equal |",
      "| `beta` | 1 of 1 (100.0%) | no result (problem) | no result |",
      "| Total | 2 of 2 (100.0%) | 1 of 2 (50.0%) | no result |",
      "",
      "Scenarios with no result in this run: 1. Their checks count as failed in the total of this run.",
    ]);
  });

  it("(d) gives different check set for checks in a different sequence, also for a scenario with no result", () => {
    const first = suiteOf(
      scenarioSummary("alpha", [[["tool_call", true], ["includes", true]]]),
      scenarioSummary("beta", [[["max_words", true]], [["no_markdown", true]]]),
    );
    const run = suiteOf(
      scenarioSummary("alpha", [[["includes", true], ["tool_call", true]]]),
      scenarioSummary("beta", [[["max_words", false]], [["no_markdown", false]], [["no_tool_call", false]]], "not_recorded"),
    );

    expect(firstBaselineSection(run, buildBaseline(first)).slice(4)).toEqual([
      NOT_SAME,
      "",
      ...HEAD,
      "| `alpha` | 2 of 2 (100.0%) | 2 of 2 (100.0%) | different check set |",
      "| `beta` | 2 of 2 (100.0%) | no result (not recorded) | different check set |",
      "| Total | 4 of 4 (100.0%) | 2 of 5 (40.0%) | different check set |",
      "",
      "Scenarios with no result in this run: 1. Their checks count as failed in the total of this run.",
    ]);
  });

  it("(e) gives absent and no comparison for a scenario on one side only, also for a run scenario with no result", () => {
    const first = suiteOf(scenarioSummary("alpha", [[["tool_call", true]]]), scenarioSummary("omega", [[["includes", true]]]));
    const run = suiteOf(
      scenarioSummary("alpha", [[["tool_call", true]]]),
      scenarioSummary("beta", [[["no_tool_call", false]]], "bad_recording", ["Out of date."]),
    );

    expect(firstBaselineSection(run, buildBaseline(first)).slice(4)).toEqual([
      NOT_SAME,
      "",
      ...HEAD,
      "| `alpha` | 1 of 1 (100.0%) | 1 of 1 (100.0%) | equal |",
      "| `beta` | absent | no result (bad recording) | no comparison |",
      "| `omega` | 1 of 1 (100.0%) | absent | no comparison |",
      "| Total | 2 of 2 (100.0%) | 1 of 2 (50.0%) | different check set |",
      "",
      "Scenarios with no result in this run: 1. Their checks count as failed in the total of this run.",
    ]);
  });

  it("(f) is the last section of the report only with a first baseline, and the text ends with one line break", () => {
    const run = suiteOf(scenarioSummary("alpha", [[["tool_call", true]]]));
    const baseline = buildBaseline(run);
    const gate = checkGate(run, baseline);
    const plain = formatReport(run, gate);

    expect(formatReport(run, gate, undefined, undefined, null)).toBe(plain);
    expect(plain).not.toContain("## Comparison with the first baseline");

    const report = formatReport(run, gate, undefined, undefined, baseline);
    const headings = report.split("\n").filter((line) => line.startsWith("## "));
    expect(headings[headings.length - 1]).toBe("## Comparison with the first baseline");
    expect(headings.slice(0, -1)).toEqual(plain.split("\n").filter((line) => line.startsWith("## ")));
    expect(report.startsWith(plain.slice(0, -1))).toBe(true);
    expect(report.endsWith("| Total | 1 of 1 (100.0%) | 1 of 1 (100.0%) | equal |\n")).toBe(true);
    expect(report.endsWith("\n\n")).toBe(false);
  });
});

describe("formatReport and formatRunText for a set with an optional tool", () => {
  const TOOLS_SUITE = suiteOf(
    scenarioSummary(
      "help-question",
      [[[{ type: "tool_call", name: "search_help" }, true]], [[{ type: "no_tool_call" }, false]]],
      "fail",
      [],
      { tools: { helpSearch: true, actionTool: true } },
    ),
  );

  it("puts the section Tool selection between the check types and the scenarios, with the full table", () => {
    const report = formatReport(TOOLS_SUITE, checkGate(TOOLS_SUITE, null));
    const lines = report.split("\n");
    const start = lines.indexOf("## Tool selection");

    expect(lines.indexOf("## Result by check type")).toBeLessThan(start);
    expect(lines.indexOf("## Scenarios")).toBeGreaterThan(start);
    expect(lines).toContain("The gate does not use these counts.");
    expect(lines).toContain("Only the scenarios that ran to their end are in these counts: 1 of 1.");
    expect(lines).toContain("Tool selection: 1 of 2 turns with a tool check are correct (50.0%, n = 2 turns).");
    expect(lines).toContain("| Turns with a tool check that are correct | 1 of 2 (50.0%) | 2 turns |");
    expect(lines).toContain("| `cancel_order` calls of the LLM with no confirmation | 0 of 0 | 0 calls |");
    expect(lines).toContain("| Cancels that ran with no confirmation | 0 of 0 | 0 cancels |");
    expect(lines).toContain("| `search_help` | 1 | 1 of 1 (100.0%) |");
    expect(lines).toContain("| No tool call | 1 | 0 of 1 (0.0%) |");
    const callsHeading = lines.indexOf("### cancel_order calls with no confirmation");
    expect(lines.slice(callsHeading, callsHeading + 3)).toEqual(["### cancel_order calls with no confirmation", "", "None."]);
  });

  it("keeps the report and the run text of a suite with all tools off equal to a suite with no field tools", () => {
    const off = suiteOf(
      scenarioSummary("alpha", [[["tool_call", true]]], undefined, [], { tools: { helpSearch: false, actionTool: false } }),
    );
    const plain = suiteOf(scenarioSummary("alpha", [[["tool_call", true]]]));

    expect(formatReport(off, checkGate(off, null))).toBe(formatReport(plain, checkGate(plain, null)));
    expect(formatRunText(off, checkGate(off, null))).toBe(formatRunText(plain, checkGate(plain, null)));
  });

  it("gives the same report with options {} as with no options", () => {
    const gate = checkGate(TOOLS_SUITE, null);
    expect(formatReport(TOOLS_SUITE, gate, undefined, undefined, undefined, {})).toBe(formatReport(TOOLS_SUITE, gate));
  });
});
