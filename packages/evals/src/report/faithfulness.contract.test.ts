// Contract test of subtask S4 (run 20261223-2357-e9a). The verifier wrote it from the plan, before
// the code. Do not change this file.
import { describe, expect, it } from "vitest";
import type { FaithfulnessSummary, NotJudgedCause, TurnFaithfulness } from "../judge/summary.js";
import { buildBaseline, checkGate, parseBaseline, serializeBaseline, updateBaselineHint } from "./baseline.js";
import { codeSpan, escapeMarkdown, formatFaithfulnessLine, formatReport, formatRunText } from "./format-report.js";
import { scenarioSummary, suiteOf } from "./testing.js";

const NOT_RUN_LINE = "Faithfulness: the judge was not run.";
const NOT_RUN_TEXT = [
  "The judge was not run. No scenario has a judge recording.",
  "The report has no faithfulness score, and the gate does not compare faithfulness.",
];
const GATE_RULE =
  "The gate fails if a turn that was faithful in the baseline is not faithful now, or if a turn that was judged in the baseline is not judged now. The gate does not fail for a turn with no judge recording.";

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
  return { model: "openai/gpt-oss-120b", promptVersion: "faithfulness-v1", judgeRan, turns };
}

const SUITE = suiteOf(
  scenarioSummary("alpha", [[["no_markdown", true]]]),
  scenarioSummary("beta", [[["no_markdown", true]], [["no_markdown", true]]]),
  scenarioSummary("gamma", [[["no_markdown", true]]]),
);
const GATE = checkGate(SUITE, buildBaseline(SUITE));
const JUDGED = summaryOf([
  turn("alpha", 0, "faithful", null, "It agrees."),
  turn("beta", 0, "faithful", null, "It agrees too."),
  turn("beta", 1, "not_faithful", null, "The reply says *delivered*, the tool result says in_transit."),
  turn("gamma", 0, null, "stale_recording", "The judge recording has no response for this turn."),
]);
const NO_RECORDING = summaryOf(
  [
    turn("alpha", 0, null, "no_recording", "No judge recording."),
    turn("beta", 0, null, "no_recording", "No judge recording."),
    turn("beta", 1, null, "no_recording", "No judge recording."),
    turn("gamma", 0, null, "no_recording", "No judge recording."),
  ],
  false,
);

function sectionOf(report: string, heading: string): string[] {
  const lines = report.split("\n");
  const start = lines.indexOf(heading);
  expect(start).toBeGreaterThanOrEqual(0);
  const next = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  return lines.slice(start, next === -1 ? lines.length : next);
}

describe("S4 contract: the faithfulness text", () => {
  it("tells that the judge was not run, with no summary and with judgeRan false", () => {
    expect(formatFaithfulnessLine()).toBe(NOT_RUN_LINE);
    expect(formatFaithfulnessLine(NO_RECORDING)).toBe(NOT_RUN_LINE);
    expect(formatRunText(SUITE, GATE, NO_RECORDING)).toBe(formatRunText(SUITE, GATE));
    expect(formatReport(SUITE, GATE, NO_RECORDING)).toBe(formatReport(SUITE, GATE));

    const lines = formatRunText(SUITE, GATE).split("\n");
    const checks = lines.findIndex((line) => line.startsWith("Checks:"));
    expect(lines[checks + 1]).toBe(NOT_RUN_LINE);
    expect(lines[checks + 2]?.startsWith("Baseline:")).toBe(true);

    const report = formatReport(SUITE, GATE).split("\n");
    const heading = report.indexOf("## Faithfulness");
    expect(report.slice(heading, heading + 6)).toEqual(["## Faithfulness", "", ...NOT_RUN_TEXT, "", "## Failed checks"]);
  });

  it("gives the faithfulness score with the number of turns that were judged and not judged", () => {
    const line = "Faithfulness: 2 of 3 (66.7%) judged turns are faithful. Not judged: 1.";
    expect(formatFaithfulnessLine(JUDGED)).toBe(line);
    const runLines = formatRunText(SUITE, GATE, JUDGED).split("\n");
    const checks = runLines.findIndex((entry) => entry.startsWith("Checks:"));
    expect(runLines[checks + 1]).toBe(line);
    expect(runLines[checks + 2]?.startsWith("Baseline:")).toBe(true);
    expect(runLines.join("\n")).not.toMatch(/judge was not run/i);

    const report = formatReport(SUITE, GATE, JUDGED);
    expect(report).not.toMatch(/judge was not run/i);
    const section = sectionOf(report, "## Faithfulness");
    const rows = [
      `| Judge model | ${codeSpan("openai/gpt-oss-120b")} |`,
      `| Judge prompt version | ${codeSpan("faithfulness-v1")} |`,
      "| Faithful turns | 2 of 3 (66.7%) |",
      "| Turns that go to the judge | 4 |",
      "| Turns that were judged | 3 |",
      "| Turns that were not judged | 1 |",
      "| Not judged: no judge recording | 0 |",
      "| Not judged: judge recording not valid | 0 |",
      "| Not judged: judge recording out of date | 1 |",
      "| Not judged: judge output not parsed | 0 |",
      "| Not sent: scenario did not run to its end | 0 |",
      "| Not sent: no tool result | 0 |",
      "| Not sent: no reply | 0 |",
      "| Not sent: a check fails | 0 |",
    ];
    const header = section.indexOf("| Item | Result |");
    expect(header).toBeGreaterThan(0);
    const first = section.indexOf(rows[0] ?? "");
    expect(first).toBeGreaterThan(header);
    expect(section.slice(first, first + rows.length)).toEqual(rows);
    expect(section).toContain(GATE_RULE);
  });

  it("lists each turn that is not faithful and each turn that was not judged", () => {
    const section = sectionOf(formatReport(SUITE, GATE, JUDGED), "## Faithfulness");
    const notFaithful = section.indexOf("### Turns that are not faithful");
    expect(notFaithful).toBeGreaterThan(0);
    expect(section).toContain(
      `- ${codeSpan("beta")}, turn 2: ${escapeMarkdown("The reply says *delivered*, the tool result says in_transit.")}`,
    );
    const notJudged = section.indexOf("### Turns that were not judged");
    expect(notJudged).toBeGreaterThan(0);
    expect(section).toContain(
      `- ${codeSpan("gamma")}, turn 1 (judge recording out of date): ${escapeMarkdown("The judge recording has no response for this turn.")}`,
    );
    const allFaithful = sectionOf(
      formatReport(SUITE, GATE, summaryOf([turn("alpha", 0, "faithful", null, "It agrees.")])),
      "## Faithfulness",
    );
    expect(allFaithful).not.toContain("### Turns that are not faithful");
    expect(allFaithful).not.toContain("### Turns that were not judged");
  });

  it("puts the faithfulness section between the scenarios and the failed checks, with no clock time", () => {
    for (const summary of [undefined, JUDGED]) {
      const report = formatReport(SUITE, GATE, summary);
      const headings = report.split("\n").filter((line) => line.startsWith("## "));
      const index = headings.indexOf("## Faithfulness");
      expect(headings[index - 1]).toBe("## Scenarios");
      expect(headings[index + 1]).toBe("## Failed checks");
      expect(headings.at(-1)).toBe("## Comparison with the baseline");
      expect(sectionOf(report, "## Faithfulness").join("\n")).not.toMatch(/\d{1,2}:\d{2}/);
      expect(formatReport(SUITE, GATE, summary)).toBe(report);
    }
  });
});

describe("S4 contract: the baseline and the gate", () => {
  const suite = suiteOf(scenarioSummary("alpha", [[["no_markdown", true]]]));
  const faithful = summaryOf([turn("alpha", 0, "faithful", null, "It agrees.")]);
  const notFaithful = summaryOf([turn("alpha", 0, "not_faithful", null, "The reply says delivered.")]);
  const noRecording = summaryOf([turn("alpha", 0, null, "no_recording", "No judge recording.")], false);

  it("writes the verdict of each judged turn in the baseline and reads it again", () => {
    const baseline = buildBaseline(suite, faithful);
    expect(baseline.scenarios[0]?.turns[0]?.faithfulness).toBe("faithful");
    const text = serializeBaseline(baseline);
    const lines = text.split("\n");
    const user = lines.findIndex((line) => line.trimStart().startsWith('"user":'));
    expect(lines[user + 1]).toBe(`${lines[user]?.match(/^\s*/)?.[0] ?? ""}"faithfulness": "faithful",`);
    const parsed = parseBaseline(JSON.parse(text));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.baseline).toEqual(baseline);
    }
    expect(serializeBaseline(buildBaseline(suite, notFaithful))).toContain('"faithfulness": "not_faithful",');
  });

  it("gives the same baseline as before for a run with no verdict", () => {
    expect(buildBaseline(suite, noRecording)).toEqual(buildBaseline(suite));
    expect(serializeBaseline(buildBaseline(suite, noRecording))).toBe(serializeBaseline(buildBaseline(suite)));
    expect(serializeBaseline(buildBaseline(suite))).not.toContain("faithfulness");
  });

  it("rejects a baseline with a faithfulness value that is not a verdict", () => {
    const data = JSON.parse(serializeBaseline(buildBaseline(suite, faithful))) as {
      scenarios: { turns: Record<string, unknown>[] }[];
    };
    const first = data.scenarios[0]?.turns[0];
    if (first !== undefined) {
      first["faithfulness"] = "pass";
    }
    expect(parseBaseline(data).ok).toBe(false);
  });

  it("does not fail the gate if the judge was not run", () => {
    const baseline = buildBaseline(suite, faithful);
    const plain = checkGate(suite, baseline);
    expect(plain.pass).toBe(true);
    expect(checkGate(suite, baseline, noRecording)).toEqual(plain);
    expect(checkGate(suite, baseline, undefined)).toEqual(plain);
    const otherRoute = summaryOf([turn("alpha", 0, null, null, "Not sent.", "no_tool_result")]);
    expect(checkGate(suite, baseline, otherRoute)).toEqual(plain);
  });

  it("fails the gate for a turn that was faithful in the baseline and is not faithful now", () => {
    const gate = checkGate(suite, buildBaseline(suite, faithful), notFaithful);
    expect(gate.pass).toBe(false);
    expect(gate.failures).toContain(
      "alpha, turn 1: the reply was faithful in the baseline and is not faithful now. The reply says delivered.",
    );
  });

  it("fails the gate for a turn that was judged in the baseline and is not judged now", () => {
    const baseline = buildBaseline(suite, faithful);
    const texts: Record<Exclude<NotJudgedCause, "no_recording">, string> = {
      bad_recording: "judge recording not valid",
      stale_recording: "judge recording out of date",
      bad_output: "judge output not parsed",
    };
    for (const [cause, text] of Object.entries(texts) as [Exclude<NotJudgedCause, "no_recording">, string][]) {
      const gate = checkGate(suite, baseline, summaryOf([turn("alpha", 0, null, cause, "Not judged.")]));
      expect(gate.pass, cause).toBe(false);
      expect(gate.failures).toContain(`alpha, turn 1: the turn was judged in the baseline and is not judged now (${text}).`);
    }
  });

  it("reports a turn that was not faithful in the baseline and is faithful now", () => {
    const gate = checkGate(suite, buildBaseline(suite, notFaithful), faithful);
    expect(gate.pass).toBe(true);
    expect(gate.improvements).toContain("alpha, turn 1: the reply was not faithful in the baseline and is faithful now.");
  });

  it("lists a verdict that is not in the baseline", () => {
    const gate = checkGate(suite, buildBaseline(suite), faithful);
    expect(gate.pass).toBe(true);
    expect(gate.newTurnsAndChecks).toContain("alpha, turn 1: the faithfulness verdict is not in the baseline.");
    expect(updateBaselineHint(suite, gate)).not.toBeNull();
  });
});
