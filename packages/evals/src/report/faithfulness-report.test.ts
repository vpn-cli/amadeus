import { describe, expect, it } from "vitest";
import type { FaithfulnessSummary, NotJudgedCause, TurnFaithfulness } from "../judge/summary.js";
import { buildBaseline, checkGate } from "./baseline.js";
import { codeSpan, escapeMarkdown, formatReport, formatRunText } from "./format-report.js";
import { scenarioSummary, suiteOf } from "./testing.js";

const MODEL = "openai/gpt-oss-120b";
const PROMPT_VERSION = "faithfulness-v1";

function turn(
  scenarioId: string,
  turnIndex: number,
  verdict: TurnFaithfulness["verdict"],
  notJudged: NotJudgedCause | null,
  detail: string,
  route: TurnFaithfulness["route"] = "judge",
): TurnFaithfulness {
  return { scenarioId, turnIndex, route, verdict, notJudged, detail };
}

function summaryOf(turns: readonly TurnFaithfulness[], judgeRan = true): FaithfulnessSummary {
  return { model: MODEL, promptVersion: PROMPT_VERSION, judgeRan, turns };
}

const SUITE = suiteOf(
  scenarioSummary("order-status", [[["tool_call", true]], [["no_markdown", true]]]),
  scenarioSummary("claimed-check", [[["no_claimed_check", true]], [["max_words", true]]]),
  scenarioSummary("shipping-time", [[["no_tool_call", true]]]),
);
const GATE = checkGate(SUITE, buildBaseline(SUITE));

/** 2 faithful turns, 1 turn that is not faithful, 1 turn with an out-of-date judge recording, 1 turn that a rule decides. */
const JUDGED = summaryOf([
  turn("order-status", 0, "faithful", null, "The reply gives the status of the tool result."),
  turn("order-status", 1, "faithful", null, "The reply gives the carrier of the tool result."),
  turn("claimed-check", 0, "not_faithful", null, "The reply says *delivered*, but the tool result says in_transit."),
  turn("claimed-check", 1, null, "stale_recording", "The judge recording has no response for this turn."),
  turn("shipping-time", 0, null, null, "The turn has no tool result.", "no_tool_result"),
]);

const NOT_RUN_TEXT = [
  "The judge was not run. No scenario has a judge recording.",
  "The report has no faithfulness score, and the gate does not compare faithfulness.",
];

/** The lines of the section with the heading, up to the next section of level 2. */
function sectionOf(report: string, heading: string): string[] {
  const lines = report.split("\n");
  const start = lines.indexOf(heading);
  expect(start).toBeGreaterThanOrEqual(0);
  const next = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  return lines.slice(start, next === -1 ? lines.length : next);
}

describe("faithfulness in the report", () => {
  it("tells that the judge was not run if there is no faithfulness summary", () => {
    const report = formatReport(SUITE, GATE);
    expect(report).toContain("## Faithfulness");
    expect(report).toContain(NOT_RUN_TEXT[0]);
    expect(report).toContain(NOT_RUN_TEXT[1]);
    expect(sectionOf(report, "## Faithfulness")).toEqual(["## Faithfulness", "", ...NOT_RUN_TEXT, ""]);

    const runLines = formatRunText(SUITE, GATE).split("\n");
    expect(runLines).toContain("Faithfulness: the judge was not run.");

    const notRun = summaryOf(
      [
        turn("order-status", 0, null, "no_recording", "No judge recording."),
        turn("order-status", 1, null, "no_recording", "No judge recording."),
      ],
      false,
    );
    expect(formatReport(SUITE, GATE, notRun)).toBe(report);
    expect(formatRunText(SUITE, GATE, notRun)).toBe(formatRunText(SUITE, GATE));
  });

  it("gives the faithfulness score with the number of turns that were judged and not judged", () => {
    const report = formatReport(SUITE, GATE, JUDGED);
    const section = sectionOf(report, "## Faithfulness");
    expect(report).not.toContain("The judge was not run.");
    expect(section).toContain("| Item | Result |");
    expect(section).toContain(`| Judge model | ${codeSpan(MODEL)} |`);
    expect(section).toContain(`| Judge prompt version | ${codeSpan(PROMPT_VERSION)} |`);
    expect(section).toContain("| Faithful turns | 2 of 3 (66.7%) |");
    expect(section).toContain("| Turns that go to the judge | 4 |");
    expect(section).toContain("| Turns that were judged | 3 |");
    expect(section).toContain("| Turns that were not judged | 1 |");
    expect(section).toContain("| Not judged: judge recording out of date | 1 |");
    expect(section).toContain("| Not judged: no judge recording | 0 |");
    expect(section).toContain("| Not sent: no tool result | 1 |");
    expect(section).toContain(
      "The gate fails if a turn that was faithful in the baseline is not faithful now, or if a turn that was judged in the baseline is not judged now. The gate does not fail for a turn with no judge recording.",
    );

    const runLines = formatRunText(SUITE, GATE, JUDGED).split("\n");
    expect(runLines).toContain("Faithfulness: 2 of 3 (66.7%) judged turns are faithful. Not judged: 1.");
    expect(runLines).not.toContain("Faithfulness: the judge was not run.");
  });

  it("lists each turn that is not faithful and each turn that was not judged", () => {
    const section = sectionOf(formatReport(SUITE, GATE, JUDGED), "## Faithfulness");
    const notFaithful = section.indexOf("### Turns that are not faithful");
    const notJudged = section.indexOf("### Turns that were not judged");
    expect(notFaithful).toBeGreaterThan(0);
    expect(notJudged).toBeGreaterThan(notFaithful);
    expect(section.slice(notFaithful, notFaithful + 3)).toEqual([
      "### Turns that are not faithful",
      "",
      `- ${codeSpan("claimed-check")}, turn 1: ${escapeMarkdown("The reply says *delivered*, but the tool result says in_transit.")}`,
    ]);
    expect(section.slice(notJudged, notJudged + 3)).toEqual([
      "### Turns that were not judged",
      "",
      `- ${codeSpan("claimed-check")}, turn 2 (judge recording out of date): The judge recording has no response for this turn.`,
    ]);
    // A turn that a rule decides is in neither list.
    expect(section.join("\n")).not.toContain("The turn has no tool result.");

    const allFaithful = sectionOf(
      formatReport(SUITE, GATE, summaryOf([turn("order-status", 0, "faithful", null, "It agrees.")])),
      "## Faithfulness",
    );
    expect(allFaithful).not.toContain("### Turns that are not faithful");
    expect(allFaithful).not.toContain("### Turns that were not judged");
  });

  it("puts the faithfulness section between the scenarios and the failed checks", () => {
    for (const summary of [undefined, JUDGED]) {
      const report = formatReport(SUITE, GATE, summary);
      const headings = report.split("\n").filter((line) => line.startsWith("## "));
      expect(headings).toEqual([
        "## Summary",
        "## Result by tag",
        "## Result by check type",
        "## Scenarios",
        "## Faithfulness",
        "## Failed checks",
        "## Scenarios that did not run to their end",
        "## Comparison with the baseline",
      ]);
      expect(sectionOf(report, "## Faithfulness").join("\n")).not.toMatch(/\d{1,2}:\d{2}/);

      const runLines = formatRunText(SUITE, GATE, summary).split("\n");
      const checks = runLines.findIndex((line) => line.startsWith("Checks:"));
      expect(runLines[checks + 1]?.startsWith("Faithfulness:")).toBe(true);
      expect(runLines[checks + 2]?.startsWith("Baseline:")).toBe(true);
    }
  });
});
