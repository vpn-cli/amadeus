import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson } from "../canonical-json.js";
import type { ToolCallRecord } from "../turn-result.js";
import { type GateResult, statusText, updateBaselineHint } from "./baseline.js";
import {
  CHECK_TYPES,
  type CheckCounts,
  countScenarioChecks,
  scenarioRan,
  type ScenarioStatus,
  type SuiteSummary,
} from "./run-suite.js";

/**
 * The text of a suite run: the lines for the terminal, and the Markdown report.
 *
 * Each function is pure. The text holds no clock time of the run, so equal recordings and an
 * equal baseline give equal text.
 */

/** The report file of the repository. */
export const DEFAULT_REPORT_FILE = fileURLToPath(new URL("../../../../docs/eval-report.md", import.meta.url));

const STATUSES: readonly ScenarioStatus[] = ["pass", "fail", "problem", "bad_recording", "not_recorded"];

function addCounts(a: CheckCounts, b: CheckCounts): CheckCounts {
  return { total: a.total + b.total, passed: a.passed + b.passed };
}

const NO_CHECKS: CheckCounts = { total: 0, passed: 0 };

/**
 * The pass rate with one decimal place, for example `83.3%`. Empty text if there are no checks.
 * The text is `100.0%` only if all checks pass, and `0.0%` only if no check passes.
 */
export function formatPassRate(counts: CheckCounts): string {
  if (counts.total === 0) {
    return "";
  }
  let tenths = Math.round((counts.passed * 1000) / counts.total);
  if (counts.passed < counts.total) {
    tenths = Math.min(tenths, 999);
  }
  if (counts.passed > 0) {
    tenths = Math.max(tenths, 1);
  }
  return `${Math.floor(tenths / 10)}.${tenths % 10}%`;
}

/** For example `15 of 18 (83.3%)`. */
export function formatCounts(counts: CheckCounts): string {
  const rate = formatPassRate(counts);
  return `${counts.passed} of ${counts.total}${rate === "" ? "" : ` (${rate})`}`;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function countStatuses(suite: SuiteSummary): Readonly<Record<ScenarioStatus, number>> {
  const counts: Record<ScenarioStatus, number> = { pass: 0, fail: 0, problem: 0, bad_recording: 0, not_recorded: 0 };
  for (const scenario of suite.scenarios) {
    counts[scenario.status] += 1;
  }
  return counts;
}

function gateSections(gate: GateResult): readonly { readonly title: string; readonly lines: readonly string[] }[] {
  return [
    { title: "Recording problems", lines: gate.recordingProblems },
    { title: "Gate failures", lines: gate.failures },
    { title: "Checks that became better", lines: gate.improvements },
    { title: "Scenarios that are not in the baseline", lines: gate.notInBaseline },
    { title: "Turns and checks that are not in the baseline", lines: gate.newTurnsAndChecks },
  ].filter((section) => section.lines.length > 0);
}

/**
 * The text of a suite run for the terminal: one line for each scenario, each failed check with its
 * reason, the totals, and the result of the gate.
 */
export function formatRunText(suite: SuiteSummary, gate: GateResult): string {
  const statusWidth = Math.max(...STATUSES.map((status) => statusText(status).length));
  const idWidth = Math.max(0, ...suite.scenarios.map((scenario) => scenario.id.length));
  const lines: string[] = [];

  for (const scenario of suite.scenarios) {
    const counts = countScenarioChecks(scenario);
    lines.push(
      [
        statusText(scenario.status).padEnd(statusWidth),
        scenario.id.padEnd(idWidth),
        `${plural(scenario.turns.length, "turn", "turns")}, ${counts.passed} of ${counts.total} checks pass`,
      ].join("  "),
    );
    if (scenarioRan(scenario.status)) {
      scenario.turns.forEach((turn, turnIndex) => {
        for (const check of turn.checks) {
          if (!check.pass) {
            lines.push(`    turn ${turnIndex + 1}, ${check.type}: ${check.detail}`);
          }
        }
      });
    }
    for (const problem of scenario.problems) {
      lines.push(`    ${problem}`);
    }
  }

  const statuses = countStatuses(suite);
  lines.push("");
  lines.push(
    `Scenarios: ${suite.scenarios.length}. ${STATUSES.map((status) => `${statusText(status)}: ${statuses[status]}`).join(", ")}.`,
  );
  lines.push(`Checks: ${formatCounts(gate.runCounts)} pass.`);
  lines.push(
    gate.baselineCounts === null ? "Baseline: none." : `Baseline: ${formatCounts(gate.baselineCounts)} passed.`,
  );
  lines.push(`Gate: ${gate.pass ? "pass" : "fail"}.`);
  for (const section of gateSections(gate)) {
    lines.push("");
    lines.push(`${section.title} (${section.lines.length}):`);
    for (const line of section.lines) {
      lines.push(`- ${line}`);
    }
  }
  const hint = updateBaselineHint(suite, gate);
  if (hint !== null) {
    lines.push("");
    lines.push(hint);
  }
  return lines.join("\n");
}

/**
 * Escapes the characters that have a function in Markdown, and puts the text on one line. The
 * ampersand is in the list because a renderer changes a character reference such as `&amp;` into
 * its character.
 */
export function escapeMarkdown(text: string): string {
  return text.replace(/\s*\r?\n\s*/g, " ").replace(/[\\`*_[\]<>|#~&]/g, "\\$&");
}

/** A Markdown code span that is correct for all text, also text with backticks and line breaks. */
export function codeSpan(text: string): string {
  const oneLine = text.replace(/\r?\n/g, " ");
  const longestRun = Math.max(0, ...(oneLine.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  const pad = oneLine.startsWith("`") || oneLine.endsWith("`") || oneLine.trim() === "" ? " " : "";
  return `${fence}${pad}${oneLine}${pad}${fence}`;
}

function quote(text: string): string {
  return codeSpan(JSON.stringify(text));
}

function formatToolCalls(toolCalls: readonly ToolCallRecord[]): string {
  if (toolCalls.length === 0) {
    return "none";
  }
  return toolCalls.map((call) => codeSpan(`${call.name}(${canonicalJson(call.args)})`)).join(", ");
}

function table(
  header: readonly string[],
  align: readonly ("left" | "right")[],
  rows: readonly (readonly string[])[],
): string[] {
  // A pipe in a cell would end the cell, also in a code span.
  const cell = (text: string): string => text.replace(/\|/g, "\\|");
  return [
    `| ${header.join(" | ")} |`,
    `| ${align.map((side) => (side === "right" ? "---:" : "---")).join(" | ")} |`,
    ...rows.map((row) => `| ${row.map(cell).join(" | ")} |`),
  ];
}

function recordingDates(suite: SuiteSummary): string {
  const times = suite.scenarios
    .map((scenario) => scenario.recordedAt)
    .filter((time): time is string => time !== null)
    .sort((a, b) => Date.parse(a) - Date.parse(b) || (a < b ? -1 : a > b ? 1 : 0));
  const first = times[0];
  const last = times[times.length - 1];
  if (first === undefined || last === undefined) {
    return "none";
  }
  return first === last ? first : `${first} to ${last}`;
}

function summarySection(suite: SuiteSummary, gate: GateResult): string[] {
  const statuses = countStatuses(suite);
  const models = [...new Set(suite.scenarios.flatMap((scenario) => scenario.models))].sort();
  const turns = suite.scenarios.reduce((sum, scenario) => sum + scenario.turns.length, 0);
  return [
    "## Summary",
    "",
    ...table(
      ["Item", "Result"],
      ["left", "left"],
      [
        ["Gate", gate.pass ? "pass" : "fail"],
        ["Checks that pass", formatCounts(gate.runCounts)],
        ["Checks that passed in the baseline", gate.baselineCounts === null ? "no baseline" : formatCounts(gate.baselineCounts)],
        ["Scenarios", String(suite.scenarios.length)],
        ["Scenarios that pass", String(statuses.pass)],
        ["Scenarios that fail", String(statuses.fail)],
        ["Scenarios with a session problem", String(statuses.problem)],
        ["Scenarios with a bad recording", String(statuses.bad_recording)],
        ["Scenarios with no recording", String(statuses.not_recorded)],
        ["Turns", String(turns)],
        ["Models", models.length === 0 ? "none" : models.map(codeSpan).join(", ")],
        ["Time of the recordings", recordingDates(suite)],
      ],
    ),
  ];
}

function tagSection(suite: SuiteSummary): string[] {
  const tags = [...new Set(suite.scenarios.flatMap((scenario) => scenario.tags))].sort();
  const rows = tags.map((tag) => {
    const scenarios = suite.scenarios.filter((scenario) => scenario.tags.includes(tag));
    const counts = scenarios.map(countScenarioChecks).reduce(addCounts, NO_CHECKS);
    return [
      codeSpan(tag),
      String(scenarios.length),
      String(scenarios.filter((scenario) => scenario.status === "pass").length),
      formatCounts(counts),
    ];
  });
  return [
    "## Result by tag",
    "",
    "A scenario with more than one tag is in the row of each of its tags.",
    "",
    ...table(["Tag", "Scenarios", "Scenarios that pass", "Checks that pass"], ["left", "right", "right", "right"], rows),
  ];
}

function checkTypeSection(suite: SuiteSummary): string[] {
  const rows: string[][] = [];
  for (const type of CHECK_TYPES) {
    let counts = NO_CHECKS;
    for (const scenario of suite.scenarios) {
      const ran = scenarioRan(scenario.status);
      for (const turn of scenario.turns) {
        for (const check of turn.checks) {
          if (check.type === type) {
            counts = addCounts(counts, { total: 1, passed: ran && check.pass ? 1 : 0 });
          }
        }
      }
    }
    if (counts.total > 0) {
      rows.push([codeSpan(type), String(counts.total), formatCounts(counts)]);
    }
  }
  return [
    "## Result by check type",
    "",
    ...table(["Check type", "Checks", "Checks that pass"], ["left", "right", "right"], rows),
  ];
}

function scenarioSection(suite: SuiteSummary): string[] {
  const rows = suite.scenarios.map((scenario) => [
    codeSpan(scenario.id),
    scenario.tags.map(codeSpan).join(", "),
    statusText(scenario.status),
    String(scenario.turns.length),
    formatCounts(countScenarioChecks(scenario)),
  ]);
  return [
    "## Scenarios",
    "",
    ...table(["Scenario", "Tags", "Status", "Turns", "Checks that pass"], ["left", "left", "left", "right", "right"], rows),
  ];
}

function failedCheckSection(suite: SuiteSummary): string[] {
  const lines: string[] = ["## Failed checks", ""];
  let found = false;
  for (const scenario of suite.scenarios) {
    if (!scenarioRan(scenario.status)) {
      continue;
    }
    scenario.turns.forEach((turn, turnIndex) => {
      const failed = turn.checks.filter((check) => !check.pass);
      if (failed.length === 0) {
        return;
      }
      found = true;
      lines.push(`### ${codeSpan(scenario.id)}, turn ${turnIndex + 1}`);
      lines.push("");
      lines.push(`- User: ${quote(turn.user)}`);
      lines.push(`- Reply of the LLM: ${quote(turn.reply)}`);
      lines.push(`- Tool calls: ${formatToolCalls(turn.toolCalls)}`);
      for (const check of failed) {
        lines.push(`- Failed check ${codeSpan(check.type)}: ${escapeMarkdown(check.detail)}`);
      }
      lines.push("");
    });
  }
  if (!found) {
    lines.push("No check failed.");
    lines.push("");
  }
  lines.pop();
  return lines;
}

function problemSection(suite: SuiteSummary): string[] {
  const lines: string[] = ["## Scenarios that did not run to their end", ""];
  const notRun = suite.scenarios.filter((scenario) => !scenarioRan(scenario.status));
  if (notRun.length === 0) {
    lines.push("All scenarios ran to their end.");
    return lines;
  }
  lines.push("The checks of these scenarios count as failed.");
  lines.push("");
  for (const scenario of notRun) {
    lines.push(
      `- ${codeSpan(scenario.id)} (${statusText(scenario.status)}): ${escapeMarkdown(scenario.problems.join(" "))}`,
    );
  }
  return lines;
}

function gateSection(suite: SuiteSummary, gate: GateResult): string[] {
  const lines: string[] = [
    "## Comparison with the baseline",
    "",
    `The gate result is **${gate.pass ? "pass" : "fail"}**.`,
    "",
    "The gate has no tolerance. It fails for each of these conditions:",
    "",
    "- a check that passed in the baseline fails now;",
    "- the pass rate is lower than the pass rate of the baseline;",
    "- a scenario, a turn or a check of the baseline is not in the run;",
    "- a scenario has a session problem;",
    "- a recording is absent, not valid or out of date;",
    "- there is no baseline.",
  ];
  const sections = gateSections(gate);
  if (sections.length === 0) {
    lines.push("");
    lines.push("The run is equal to the baseline.");
  }
  for (const section of sections) {
    lines.push("");
    lines.push(`### ${section.title}`);
    lines.push("");
    for (const line of section.lines) {
      lines.push(`- ${escapeMarkdown(line)}`);
    }
  }
  const hint = updateBaselineHint(suite, gate);
  if (hint !== null) {
    lines.push("");
    lines.push(escapeMarkdown(hint));
  }
  return lines;
}

/** The Markdown report of a suite run. Equal input gives equal text. */
export function formatReport(suite: SuiteSummary, gate: GateResult): string {
  const sections: string[][] = [
    [
      "# Eval report",
      "",
      "The command `pnpm eval run --report` writes this file. Do not edit it by hand.",
      "",
      "The run used recorded LLM responses. It sent no request to a provider, and it needs no API key.",
      "The session runtime, the tool executor and the graders are the real code of the product.",
    ],
    summarySection(suite, gate),
    tagSection(suite),
    checkTypeSection(suite),
    scenarioSection(suite),
    failedCheckSection(suite),
    problemSection(suite),
    gateSection(suite, gate),
  ];
  return `${sections.map((section) => section.join("\n")).join("\n\n")}\n`;
}

/** Writes the report file, with its directory. */
export async function writeReport(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, "utf8");
}
