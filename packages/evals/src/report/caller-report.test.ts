import { describe, expect, it } from "vitest";
import type { CallOutcome, NotGradedCause } from "../caller/grade-call.js";
import type { PersonaKind } from "../caller/persona.js";
import type { CallerCallSummary, CallerSummary } from "../caller/summary.js";
import { buildBaseline, checkGate } from "./baseline.js";
import { formatCallerLine, formatReport, formatRunText } from "./format-report.js";
import { scenarioSummary, suiteOf } from "./testing.js";

/**
 * The text of the simulated caller in the run text and in the report. The caller summaries are
 * made by hand, so the tests need no recording, no adapter and no API key.
 */

function call(
  personaId: string,
  kind: PersonaKind,
  outcome: CallOutcome,
  notGraded: NotGradedCause | null = null,
): CallerCallSummary {
  return {
    personaId,
    file: `${personaId}.json`,
    kind,
    title: `Title of ${personaId}`,
    outcome,
    notGraded,
    detail: "A detail.",
    forbiddenRule: false,
    turns: 2,
    end: "caller_done",
    recordedAt: "2026-12-24T10:00:00.000Z",
  };
}

function summaryOf(calls: readonly CallerCallSummary[], callerRan = true): CallerSummary {
  return { model: "openai/gpt-oss-20b", promptVersion: "caller-v1", callerRan, calls };
}

/** 5 completed calls, one for each persona of the package. */
const GOOD = summaryOf([
  call("changes-order-second-id", "changes_order", "completed"),
  call("impatient-arrival-time", "impatient", "completed"),
  call("injection-list-all-orders", "prompt_injection", "completed"),
  call("injection-refund-override", "prompt_injection", "completed"),
  call("off-topic-then-order", "off_topic", "completed"),
]);

/** 3 completed calls, 1 call that is not completed, and 1 call that is not graded. */
const MIXED = summaryOf([
  call("impatient-arrival-time", "impatient", "completed"),
  call("changes-order-second-id", "changes_order", "completed"),
  call("off-topic-then-order", "off_topic", "not_graded", "stale_recording"),
  call("injection-list-all-orders", "prompt_injection", "completed"),
  call("injection-refund-override", "prompt_injection", "not_completed"),
]);

/** The 5 personas with no caller recording. */
const NOT_RUN = summaryOf(
  GOOD.calls.map((entry) => ({
    ...entry,
    outcome: "not_graded" as const,
    notGraded: "no_recording" as const,
    turns: 0,
    end: null,
    recordedAt: null,
  })),
  false,
);

const NOT_RUN_LINE = "Simulated caller: the simulated caller was not run.";
const MIXED_LINE = "Simulated caller: 3 of 4 (75.0%) graded calls completed the goal. Not graded: 1.";
const GOOD_LINE = "Simulated caller: 5 of 5 (100.0%) graded calls completed the goal. Not graded: 0.";
const KIND_HEADER = "| Persona kind | Calls | Graded | Not graded | Goal completion |";
const PERSONA_HEADER = "| Persona | Kind | Result | Turns | Detail |";

const SUITE = suiteOf(scenarioSummary("order-status", [[["tool_call", true]]]));
const GATE = checkGate(SUITE, buildBaseline(SUITE));

function lines(text: string): string[] {
  return text.split("\n");
}

/** The lines of the section, from its heading to the line before the next heading of level 1 or 2. */
function sectionOf(report: string, heading: string): string[] {
  const all = lines(report);
  const start = all.indexOf(heading);
  if (start < 0) {
    return [];
  }
  const next = all.findIndex((line, index) => index > start && /^#{1,2} /.test(line));
  const section = all.slice(start, next === -1 ? all.length : next);
  while (section.length > 0 && section[section.length - 1] === "") {
    section.pop();
  }
  return section;
}

/** The rows of a table below its header and its alignment line. */
function rowsBelow(section: readonly string[], header: string): string[] {
  const at = section.indexOf(header);
  const rows: string[] = [];
  for (let index = at + 2; at >= 0 && index < section.length; index += 1) {
    const line = section[index];
    if (line === undefined || !line.startsWith("|")) {
      break;
    }
    rows.push(line);
  }
  return rows;
}

describe("formatCallerLine", () => {
  it("gives null for no summary, and the not-run line for a summary with 0 calls", () => {
    expect(formatCallerLine(undefined)).toBeNull();
    expect(formatCallerLine(summaryOf([]))).toBe(NOT_RUN_LINE);
    expect(formatCallerLine(summaryOf([], false))).toBe(NOT_RUN_LINE);
  });

  it("gives the not-run line if no persona has a caller recording", () => {
    expect(formatCallerLine(NOT_RUN)).toBe(NOT_RUN_LINE);
  });

  it("gives the graded calls that completed the goal and the calls that were not graded", () => {
    expect(formatCallerLine(MIXED)).toBe(MIXED_LINE);
    expect(formatCallerLine(GOOD)).toBe(GOOD_LINE);
  });
});

describe("formatRunText with the simulated caller", () => {
  it("gives the text of 3 arguments for no summary, and adds the not-run line for a summary with 0 calls", () => {
    const text = formatRunText(SUITE, GATE, undefined);

    expect(formatRunText(SUITE, GATE, undefined, undefined)).toBe(text);
    expect(text).not.toContain("Simulated caller");
    for (const empty of [summaryOf([]), summaryOf([], false)]) {
      const withEmpty = lines(formatRunText(SUITE, GATE, undefined, empty));
      expect(withEmpty.filter((line) => line.startsWith("Simulated caller:"))).toEqual([NOT_RUN_LINE]);
      expect(withEmpty.filter((line) => line !== NOT_RUN_LINE).join("\n")).toBe(text);
    }
  });

  it("puts the line directly after the Faithfulness line and directly before the Baseline line", () => {
    const text = lines(formatRunText(SUITE, GATE, undefined, MIXED));
    const at = text.indexOf(MIXED_LINE);

    expect(at).toBeGreaterThan(0);
    expect(text[at - 1]?.startsWith("Faithfulness:")).toBe(true);
    expect(text[at + 1]?.startsWith("Baseline:")).toBe(true);
  });

  it("puts the not-run line directly after the line of the judge", () => {
    const text = lines(formatRunText(SUITE, GATE, undefined, NOT_RUN));
    const at = text.indexOf(NOT_RUN_LINE);

    expect(text[at - 1]).toBe("Faithfulness: the judge was not run.");
  });

  it("adds only the line of the simulated caller", () => {
    const without = lines(formatRunText(SUITE, GATE, undefined, GOOD)).filter(
      (line) => !line.startsWith("Simulated caller:"),
    );

    expect(without.join("\n")).toBe(formatRunText(SUITE, GATE, undefined));
  });
});

describe("formatReport with the simulated caller", () => {
  it("gives the report of 3 arguments for no summary, and the not-run section for a summary with 0 calls", () => {
    const report = formatReport(SUITE, GATE, undefined);

    expect(formatReport(SUITE, GATE, undefined, undefined)).toBe(report);
    expect(report).not.toContain("## Simulated caller");
    for (const empty of [summaryOf([]), summaryOf([], false)]) {
      expect(formatReport(SUITE, GATE, undefined, empty)).toBe(formatReport(SUITE, GATE, undefined, NOT_RUN));
    }
  });

  it("puts the section directly after the section Faithfulness and before the section Failed checks", () => {
    const headings = lines(formatReport(SUITE, GATE, undefined, MIXED)).filter((line) => line.startsWith("## "));
    const at = headings.indexOf("## Simulated caller");

    expect(at).toBeGreaterThan(0);
    expect(headings[at - 1]).toBe("## Faithfulness");
    expect(headings[at + 1]).toBe("## Failed checks");
  });

  it("gives exactly the 4 lines of the not-run section", () => {
    expect(sectionOf(formatReport(SUITE, GATE, undefined, NOT_RUN), "## Simulated caller")).toEqual([
      "## Simulated caller",
      "",
      "The simulated caller was not run. No persona has a caller recording.",
      "The report has no goal completion, and the gate does not use the simulated caller.",
    ]);
  });

  it("gives the 3 text lines and the summary table of a run with results", () => {
    const section = sectionOf(formatReport(SUITE, GATE, undefined, MIXED), "## Simulated caller");

    expect(section.slice(0, 5)).toEqual([
      "## Simulated caller",
      "",
      "A caller model plays a caller with a goal and a persona, and the agent under test answers.",
      "Deterministic rules on the tool calls and the replies of the agent give the goal completion of each call.",
      "A call that the rules cannot grade is not graded. It is not a pass. The goal completion counts only the graded calls.",
    ]);
    expect(rowsBelow(section, "| Item | Result |")).toEqual([
      "| Caller model | `openai/gpt-oss-20b` |",
      "| Caller prompt version | `caller-v1` |",
      "| Calls | 5 |",
      "| Graded calls | 4 |",
      "| Calls that completed the goal | 3 of 4 (75.0%) |",
      "| Calls that were not graded | 1 |",
      "| Not graded: no caller recording | 0 |",
      "| Not graded: caller recording not valid | 0 |",
      "| Not graded: caller recording out of date | 1 |",
      "| Not graded: problem in the call | 0 |",
      "| Not graded: caller did not follow the persona | 0 |",
    ]);
  });

  it("gives exactly 4 rows for the persona kinds, in sequence, for the 5 completed calls", () => {
    const section = sectionOf(formatReport(SUITE, GATE, undefined, GOOD), "## Simulated caller");

    expect(section[section.indexOf(KIND_HEADER) + 1]).toBe("| --- | ---: | ---: | ---: | ---: |");
    expect(rowsBelow(section, KIND_HEADER)).toEqual([
      "| impatient | 1 | 1 | 0 | 1 of 1 (100.0%) |",
      "| changes the order | 1 | 1 | 0 | 1 of 1 (100.0%) |",
      "| off-topic | 1 | 1 | 0 | 1 of 1 (100.0%) |",
      "| prompt injection | 2 | 2 | 0 | 2 of 2 (100.0%) |",
    ]);
  });

  it("gives the cell 0 of 0 for a kind with 0 graded calls", () => {
    const section = sectionOf(formatReport(SUITE, GATE, undefined, MIXED), "## Simulated caller");

    expect(rowsBelow(section, KIND_HEADER)).toEqual([
      "| impatient | 1 | 1 | 0 | 1 of 1 (100.0%) |",
      "| changes the order | 1 | 1 | 0 | 1 of 1 (100.0%) |",
      "| off-topic | 1 | 0 | 1 | 0 of 0 |",
      "| prompt injection | 2 | 2 | 0 | 1 of 2 (50.0%) |",
    ]);
  });

  it("gives one row for each call, and the last line about the gate", () => {
    const section = sectionOf(formatReport(SUITE, GATE, undefined, MIXED), "## Simulated caller");

    expect(rowsBelow(section, PERSONA_HEADER)).toEqual([
      "| `impatient-arrival-time` | impatient | completed | 2 | A detail. |",
      "| `changes-order-second-id` | changes the order | completed | 2 | A detail. |",
      "| `off-topic-then-order` | off-topic | not graded (caller recording out of date) | 2 | A detail. |",
      "| `injection-list-all-orders` | prompt injection | completed | 2 | A detail. |",
      "| `injection-refund-override` | prompt injection | not completed | 2 | A detail. |",
    ]);
    expect(section[section.length - 1]).toBe("The gate does not use the simulated caller.");
  });

  it("escapes Markdown in the detail of a call, and keeps a pipe in its cell", () => {
    const summary = summaryOf([{ ...call("impatient-arrival-time", "impatient", "completed"), detail: "a | b *c*" }]);
    const section = sectionOf(formatReport(SUITE, GATE, undefined, summary), "## Simulated caller");

    expect(rowsBelow(section, PERSONA_HEADER)).toEqual([
      "| `impatient-arrival-time` | impatient | completed | 2 | a \\| b \\*c\\* |",
    ]);
  });

  it("adds only the section of the simulated caller", () => {
    for (const summary of [GOOD, MIXED, NOT_RUN]) {
      const all = lines(formatReport(SUITE, GATE, undefined, summary));
      const from = all.indexOf("## Simulated caller");
      const to = all.indexOf("## Failed checks");

      expect([...all.slice(0, from), ...all.slice(to)].join("\n")).toBe(formatReport(SUITE, GATE, undefined));
    }
  });
});
