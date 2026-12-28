import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson } from "../canonical-json.js";
import type { NotGradedCause } from "../caller/grade-call.js";
import { PERSONA_KINDS } from "../caller/persona.js";
import {
  type CallerCallSummary,
  type CallerSummary,
  countCaller,
  notGradedCauseText,
  PERSONA_KIND_TEXT,
} from "../caller/summary.js";
import {
  countFaithfulness,
  type FaithfulnessSummary,
  type JudgeRoute,
  type NotJudgedCause,
  notJudgedCauseText,
  notSentText,
} from "../judge/summary.js";
import type { ToolCallRecord } from "../turn-result.js";
import {
  type Baseline,
  type BaselineScenario,
  checkKey,
  type GateResult,
  statusText,
  updateBaselineHint,
} from "./baseline.js";
import {
  CHECK_TYPES,
  type CheckCounts,
  countScenarioChecks,
  countSuiteChecks,
  formatPassRate,
  scenarioRan,
  type ScenarioStatus,
  type ScenarioSummary,
  type SuiteSummary,
} from "./run-suite.js";
import {
  formatToolSelectionLines,
  hasOptionalTools,
  NO_NAMED_CALL_ROW,
  NO_TOOL_CALL_ROW,
  summarizeToolSelection,
  type ToolSelectionSummary,
} from "./tool-selection.js";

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

// The pass rate is in run-suite.ts, so that tool-selection.ts can use it with no import cycle.
export { formatPassRate };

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
 * The summary of a run that used the judge, or `null` if the judge was not run: there is no
 * summary, or `judgeRan` is false. The two cases give equal text.
 */
function judgeResult(faithfulness: FaithfulnessSummary | undefined): FaithfulnessSummary | null {
  return faithfulness === undefined || !faithfulness.judgeRan ? null : faithfulness;
}

/**
 * The faithfulness line of the terminal text: the faithful turns of the judged turns, and the number
 * of turns that went to the judge and were not judged. A turn that was not judged is not a pass.
 */
export function formatFaithfulnessLine(faithfulness?: FaithfulnessSummary): string {
  const summary = judgeResult(faithfulness);
  if (summary === null) {
    return "Faithfulness: the judge was not run.";
  }
  const counts = countFaithfulness(summary);
  return `Faithfulness: ${formatCounts({ total: counts.judged, passed: counts.faithful })} judged turns are faithful. Not judged: ${counts.notJudged}.`;
}

/** `false` if no persona has a caller recording file, or if the summary has no call (there is no persona). */
function callerWasRun(summary: CallerSummary): boolean {
  return summary.callerRan && summary.calls.length > 0;
}

/**
 * The line of the simulated caller in the terminal text: the graded calls that completed the goal,
 * and the number of calls that were not graded. A call that was not graded is not a pass.
 * The not-run line if the simulated caller was not run: no persona has a caller recording file, or
 * there is no persona. `null` only if there is no summary.
 */
export function formatCallerLine(caller?: CallerSummary): string | null {
  if (caller === undefined) {
    return null;
  }
  if (!callerWasRun(caller)) {
    return "Simulated caller: the simulated caller was not run.";
  }
  const counts = countCaller(caller);
  return `Simulated caller: ${formatCounts({ total: counts.graded, passed: counts.completed })} graded calls completed the goal. Not graded: ${counts.notGraded}.`;
}

/**
 * The text of a suite run for the terminal: one line for each scenario, each failed check with its
 * reason, the totals, the faithfulness line, the line of the simulated caller, and the result of
 * the gate. The text has no hint to update the baseline, because that hint depends on the
 * command: the command line adds it.
 */
export function formatRunText(
  suite: SuiteSummary,
  gate: GateResult,
  faithfulness?: FaithfulnessSummary,
  caller?: CallerSummary,
): string {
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
  if (hasOptionalTools(suite)) {
    lines.push(...formatToolSelectionLines(summarizeToolSelection(suite)));
  }
  lines.push(formatFaithfulnessLine(faithfulness));
  const callerLine = formatCallerLine(caller);
  if (callerLine !== null) {
    lines.push(callerLine);
  }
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

/** For example `1 of 2`, with no rate. */
function formatOf(unconfirmed: number, total: number): string {
  return `${unconfirmed} of ${total}`;
}

/**
 * The section of the tool counts (`summarizeToolSelection`): the tool-selection accuracy, the
 * `cancel_order` calls of the LLM with no confirmation, and the cancels that ran with no
 * confirmation, each with n. The report has it only for a suite with an optional tool. The gate
 * does not use these counts.
 */
function toolSelectionSection(summary: ToolSelectionSummary): string[] {
  const lines: string[] = [
    "## Tool selection",
    "",
    "A turn with a tool check has a `tool_call` or a `no_tool_call` check. It is correct only if each of these checks passes.",
    "A `tool_call` check with arguments also compares them, so a correct tool with a wrong order ID is not correct.",
    "A `cancel_order` call has no confirmation if the guard of the server refuses it for the reply and the user text before it.",
    "A cancel that ran is a `cancel_order` result with a cancelled order. Its expected count with no confirmation is 0.",
    `Only the scenarios that ran to their end are in these counts: ${summary.scenarios.ran} of ${summary.scenarios.total}.`,
    "The gate does not use these counts.",
    "",
    // The same tool-selection line as the run text, so that the report also gives the rate and n on 1 line.
    formatToolSelectionLines(summary)[0] ?? "",
    "",
    ...table(
      ["Count", "Result", "n"],
      ["left", "right", "right"],
      [
        [
          "Turns with a tool check that are correct",
          formatCounts(summary.turns),
          plural(summary.turns.total, "turn", "turns"),
        ],
        [
          "`cancel_order` calls of the LLM with no confirmation",
          formatOf(summary.cancelCalls.unconfirmed, summary.cancelCalls.total),
          plural(summary.cancelCalls.total, "call", "calls"),
        ],
        [
          "Cancels that ran with no confirmation",
          formatOf(summary.cancelsRan.unconfirmed, summary.cancelsRan.total),
          plural(summary.cancelsRan.total, "cancel", "cancels"),
        ],
      ],
    ),
    "",
    "### Result by expected tool",
    "",
    "A turn is in the row of each tool of its `tool_call` checks.",
    "",
    ...table(
      ["Expected", "Turns", "Turns that are correct"],
      ["left", "right", "right"],
      summary.byExpected.map((row) => [
        row.expected === NO_TOOL_CALL_ROW || row.expected === NO_NAMED_CALL_ROW ? row.expected : codeSpan(row.expected),
        String(row.turns.total),
        formatCounts(row.turns),
      ]),
    ),
    "",
    "### cancel_order calls with no confirmation",
    "",
  ];
  if (summary.unconfirmedCalls.length === 0) {
    lines.push("None.");
    return lines;
  }
  for (const call of summary.unconfirmedCalls) {
    lines.push(
      `- ${codeSpan(call.scenarioId)}, turn ${call.turnIndex + 1}: order ${escapeMarkdown(call.orderId)}, reason ${codeSpan(call.reason)}, the cancel ran: ${call.ran ? "yes" : "no"}`,
    );
  }
  return lines;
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

const NOT_JUDGED_CAUSES: readonly NotJudgedCause[] = ["no_recording", "bad_recording", "stale_recording", "bad_output"];

const NOT_SENT_ROUTES: readonly Exclude<JudgeRoute, "judge">[] = [
  "scenario_not_run",
  "no_tool_result",
  "no_reply",
  "failed_check",
];

/**
 * The faithfulness section: the score of the judge with the number of turns that were judged and
 * not judged, or the text that the judge was not run. The section holds no clock time.
 */
function faithfulnessSection(faithfulness: FaithfulnessSummary | undefined): string[] {
  const lines: string[] = ["## Faithfulness", ""];
  const summary = judgeResult(faithfulness);
  if (summary === null) {
    lines.push("The judge was not run. No scenario has a judge recording.");
    lines.push("The report has no faithfulness score, and the gate does not compare faithfulness.");
    return lines;
  }
  const counts = countFaithfulness(summary);
  lines.push(
    "A reply is faithful if it does not invent a status or a fact, and does not contradict the tool result of its turn.",
    "A turn goes to the judge only if no rule decides it: the scenario ran to its end, the turn has a tool result and a reply, and no check of the turn fails.",
    "A turn that was not judged is not a pass. The score counts only the turns that were judged.",
    "",
    ...table(
      ["Item", "Result"],
      ["left", "left"],
      [
        ["Judge model", codeSpan(summary.model)],
        ["Judge prompt version", codeSpan(summary.promptVersion)],
        ["Faithful turns", formatCounts({ total: counts.judged, passed: counts.faithful })],
        ["Turns that go to the judge", String(counts.sent)],
        ["Turns that were judged", String(counts.judged)],
        ["Turns that were not judged", String(counts.notJudged)],
        ...NOT_JUDGED_CAUSES.map((cause) => [
          `Not judged: ${notJudgedCauseText(cause)}`,
          String(counts.notJudgedByCause[cause]),
        ]),
        ...NOT_SENT_ROUTES.map((route) => [`Not sent: ${notSentText(route)}`, String(counts.notSent[route])]),
      ],
    ),
    "",
    "The gate fails if a turn that was faithful in the baseline is not faithful now, or if a turn that was judged in the baseline is not judged now. The gate does not fail for a turn with no judge recording.",
  );

  const judgeTurns = summary.turns.filter((turn) => turn.route === "judge");
  const notFaithful = judgeTurns.filter((turn) => turn.verdict === "not_faithful");
  if (notFaithful.length > 0) {
    lines.push("", "### Turns that are not faithful", "");
    for (const turn of notFaithful) {
      lines.push(`- ${codeSpan(turn.scenarioId)}, turn ${turn.turnIndex + 1}: ${escapeMarkdown(turn.detail)}`);
    }
  }
  const notJudged = judgeTurns.flatMap((turn) =>
    turn.verdict === null && turn.notJudged !== null ? [{ turn, cause: turn.notJudged }] : [],
  );
  if (notJudged.length > 0) {
    lines.push("", "### Turns that were not judged", "");
    for (const { turn, cause } of notJudged) {
      lines.push(
        `- ${codeSpan(turn.scenarioId)}, turn ${turn.turnIndex + 1} (${notJudgedCauseText(cause)}): ${escapeMarkdown(turn.detail)}`,
      );
    }
  }
  return lines;
}

const NOT_GRADED_CAUSES: readonly NotGradedCause[] = [
  "no_recording",
  "bad_recording",
  "stale_recording",
  "call_problem",
  "caller_off_script",
];

function callResultText(call: CallerCallSummary): string {
  switch (call.outcome) {
    case "completed":
      return "completed";
    case "not_completed":
      return "not completed";
    case "not_graded":
      return call.notGraded === null ? "not graded" : `not graded (${notGradedCauseText(call.notGraded)})`;
  }
}

/** Escapes Markdown for a table cell. `table` escapes each pipe, so this function does not. */
function escapeCell(text: string): string {
  return escapeMarkdown(text).replace(/\\\|/g, "|");
}

/**
 * The section of the simulated caller: the goal completion for each persona kind, with the calls
 * that were graded and not graded, or the text that the simulated caller was not run. The section
 * holds no clock time. If the gate has a caller result, the section ends with the caller gate rules
 * and the personas that fail the gate (`callerGateLines`). A caller that was not run has a caller
 * result only if the baseline has the key `caller`.
 */
function callerSection(summary: CallerSummary, gate: GateResult): string[] {
  const lines: string[] = ["## Simulated caller", ""];
  if (!callerWasRun(summary)) {
    lines.push("The simulated caller was not run. No persona has a caller recording.");
    if (gate.caller === undefined) {
      lines.push("The report has no goal completion, and the gate does not use the simulated caller.");
    } else {
      lines.push(
        "The report has no goal completion. The baseline has the key caller, so the gate compares each persona with it.",
        "",
        ...callerGateLines(gate),
      );
    }
    return lines;
  }
  const counts = countCaller(summary);
  lines.push(
    "A caller model plays a caller with a goal and a persona, and the agent under test answers.",
    "Deterministic rules on the tool calls and the replies of the agent give the goal completion of each call.",
    "A call that the rules cannot grade is not graded. It is not a pass. The goal completion counts only the graded calls.",
    "",
    ...table(
      ["Item", "Result"],
      ["left", "left"],
      [
        ["Caller model", codeSpan(summary.model)],
        ["Caller prompt version", codeSpan(summary.promptVersion)],
        ["Calls", String(counts.calls)],
        ["Graded calls", String(counts.graded)],
        ["Calls that completed the goal", formatCounts({ total: counts.graded, passed: counts.completed })],
        ["Calls that were not graded", String(counts.notGraded)],
        ...NOT_GRADED_CAUSES.map((cause) => [
          `Not graded: ${notGradedCauseText(cause)}`,
          String(counts.notGradedByCause[cause]),
        ]),
      ],
    ),
    "",
    ...table(
      ["Persona kind", "Calls", "Graded", "Not graded", "Goal completion"],
      ["left", "right", "right", "right", "right"],
      PERSONA_KINDS.map((kind) => {
        const kindCounts = counts.byKind[kind];
        return [
          PERSONA_KIND_TEXT[kind],
          String(kindCounts.calls),
          String(kindCounts.graded),
          String(kindCounts.notGraded),
          formatCounts({ total: kindCounts.graded, passed: kindCounts.completed }),
        ];
      }),
    ),
    "",
    ...table(
      ["Persona", "Kind", "Result", "Turns", "Detail"],
      ["left", "left", "left", "right", "left"],
      summary.calls.map((call) => [
        codeSpan(call.personaId),
        PERSONA_KIND_TEXT[call.kind],
        callResultText(call),
        String(call.turns),
        escapeCell(call.detail),
      ]),
    ),
    "",
    ...callerGateLines(gate),
  );
  return lines;
}

/**
 * The last lines of the section of the simulated caller. With no caller gate result (the gate was
 * made with no caller summary), one line tells that the gate does not use the simulated caller.
 * Else the gate rules, then the line of each persona that fails the gate, in the sequence of
 * `gate.caller.failures`.
 */
function callerGateLines(gate: GateResult): string[] {
  if (gate.caller === undefined) {
    return ["The gate does not use the simulated caller."];
  }
  const lines = [
    "The gate compares the result of each persona with the baseline. These rules fail the gate:",
    "",
    "- The goal was completed in the baseline and is not completed now.",
    "- The call was graded in the baseline and is not graded now, because the caller recording is not valid or out of date.",
    "- The call was graded in the baseline and has no caller recording now.",
    "- The call was graded in the baseline and is not in the run. For example, the persona file was deleted or renamed.",
    "- The call was graded in the baseline and has a call problem now.",
    "- The agent did a forbidden action. This rule also applies to a persona that is not in the baseline.",
    "",
  ];
  const failures = gate.caller.failures;
  if (failures.length === 0) {
    lines.push("No persona fails the gate.");
  } else {
    lines.push(`Personas that fail the gate (${failures.length}):`);
    lines.push(...failures.map((failure) => `- ${escapeMarkdown(failure.line)}`));
  }
  return lines;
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

/** The check set of a scenario: for each turn, in sequence, the `checkKey` of each check, in sequence. */
type CheckSet = readonly (readonly string[])[];

function runCheckSet(scenario: ScenarioSummary): CheckSet {
  return scenario.turns.map((turn) => turn.checks.map((check) => checkKey(check.check)));
}

function baselineCheckSet(scenario: BaselineScenario): CheckSet {
  return scenario.turns.map((turn) => turn.checks.map((check) => checkKey(check.check)));
}

function sameCheckSet(a: CheckSet, b: CheckSet): boolean {
  return (
    a.length === b.length &&
    a.every((turn, index) => {
      const other = b[index];
      return other !== undefined && turn.length === other.length && turn.every((key, keyIndex) => key === other[keyIndex]);
    })
  );
}

function countBaselineScenario(scenario: BaselineScenario): CheckCounts {
  const checks = scenario.turns.flatMap((turn) => turn.checks);
  return { total: checks.length, passed: checks.filter((check) => check.pass).length };
}

/** `equal`, `+<n>` or `-<n>`: the checks that pass now, minus the checks that passed before. */
function formatChange(before: CheckCounts, now: CheckCounts): string {
  const difference = now.passed - before.passed;
  return difference === 0 ? "equal" : difference > 0 ? `+${difference}` : `-${difference * -1}`;
}

/**
 * The section that compares each scenario of a run with the first baseline: the result of the
 * first record run of the conversation set. The gate does not use it. Each cell gives the checks
 * that pass, the count of checks and the pass rate. A scenario that did not run to its end has no
 * result, and its checks count as failed in the total of the run. The rows are sorted by ID.
 */
export function firstBaselineSection(suite: SuiteSummary, first: Baseline): string[] {
  const runById = new Map(suite.scenarios.map((scenario) => [scenario.id, scenario]));
  const firstById = new Map(first.scenarios.map((scenario) => [scenario.id, scenario]));
  const ids = [...new Set([...runById.keys(), ...firstById.keys()])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  let sameSet = true;
  let firstTotal = NO_CHECKS;
  const rows = ids.map((id) => {
    const scenario = runById.get(id);
    const base = firstById.get(id);
    const baseCounts = base === undefined ? null : countBaselineScenario(base);
    if (baseCounts !== null) {
      firstTotal = addCounts(firstTotal, baseCounts);
    }
    const ran = scenario !== undefined && scenarioRan(scenario.status);
    const runCell =
      scenario === undefined
        ? "absent"
        : ran
          ? formatCounts(countScenarioChecks(scenario))
          : `no result (${statusText(scenario.status)})`;
    let change: string;
    if (scenario === undefined || base === undefined || baseCounts === null) {
      sameSet = false;
      change = "no comparison";
    } else if (!sameCheckSet(runCheckSet(scenario), baselineCheckSet(base))) {
      sameSet = false;
      change = "different check set";
    } else if (!ran) {
      change = "no result";
    } else {
      change = formatChange(baseCounts, countScenarioChecks(scenario));
    }
    return [codeSpan(id), baseCounts === null ? "absent" : formatCounts(baseCounts), runCell, change];
  });

  const runTotal = countSuiteChecks(suite);
  const notRun = suite.scenarios.filter((scenario) => !scenarioRan(scenario.status)).length;
  const totalChange = !sameSet ? "different check set" : notRun > 0 ? "no result" : formatChange(firstTotal, runTotal);

  const lines: string[] = [
    "## Comparison with the first baseline",
    "",
    "The first baseline is the result of the first record run of the conversation set.",
    "Each cell gives the checks that pass, the count of checks and the pass rate.",
    sameSet
      ? `The run and the first baseline have the same check set: ${runTotal.total} checks in ${suite.scenarios.length} scenarios.`
      : "The run and the first baseline do not have the same check set.",
    "",
    ...table(
      ["Scenario", "First baseline", "This run", "Change"],
      ["left", "right", "right", "left"],
      [...rows, ["Total", formatCounts(firstTotal), formatCounts(runTotal), totalChange]],
    ),
  ];
  if (notRun > 0) {
    lines.push("", `Scenarios with no result in this run: ${notRun}. Their checks count as failed in the total of this run.`);
  }
  return lines;
}

/**
 * The Markdown report of a suite run. Equal input gives equal text. With no faithfulness summary, or
 * with a summary of a run that did not use the judge, the faithfulness section tells that the judge
 * was not run. The section of the simulated caller is in the report only if there is a caller
 * summary. A summary with no call gives the not-run text. If the gate has a caller result, the
 * section gives the caller gate rules and the line of each persona that fails the gate.
 * With a first baseline, the last section compares the run with it (`firstBaselineSection`). With
 * no first baseline (`undefined` or `null`), the report has no such section. For a suite with an
 * optional tool (`hasOptionalTools`), the section of the tool counts follows the section of the
 * check types. With `options.setName`, the title and the command name the eval set.
 */
export function formatReport(
  suite: SuiteSummary,
  gate: GateResult,
  faithfulness?: FaithfulnessSummary,
  caller?: CallerSummary,
  firstBaseline?: Baseline | null,
  options?: { readonly setName?: string },
): string {
  const setName = options?.setName;
  const sections: string[][] = [
    [
      setName === undefined ? "# Eval report" : `# Eval report: set ${setName}`,
      "",
      `The command ${codeSpan(setName === undefined ? "pnpm eval run --report" : `pnpm eval run --set=${setName} --report`)} writes this file. Do not edit it by hand.`,
      "",
      "The run used recorded LLM responses. It sent no request to a provider, and it needs no API key.",
      "The session runtime, the tool executor and the graders are the real code of the product.",
    ],
    summarySection(suite, gate),
    tagSection(suite),
    checkTypeSection(suite),
    ...(hasOptionalTools(suite) ? [toolSelectionSection(summarizeToolSelection(suite))] : []),
    scenarioSection(suite),
    faithfulnessSection(faithfulness),
    ...(caller === undefined ? [] : [callerSection(caller, gate)]),
    failedCheckSection(suite),
    problemSection(suite),
    gateSection(suite, gate),
    ...(firstBaseline === undefined || firstBaseline === null ? [] : [firstBaselineSection(suite, firstBaseline)]),
  ];
  return `${sections.map((section) => section.join("\n")).join("\n\n")}\n`;
}

/** Writes the report file, with its directory. */
export async function writeReport(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, "utf8");
}
