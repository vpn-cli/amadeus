// Locked contract test of run 20261224-0212-eot, subtask S4. The verifier wrote it from the plan.
// Do not change this file. If it is wrong, report a dispute.
import type { VadLabel } from "@amadeus/server/src/adapters/fakes/fake-vad.js";
import { describe, expect, it } from "vitest";
import { buildClipTruth } from "./manifest.js";
import { sweepTurnPolicy, textRulePoints } from "./policy-sweep.js";
import { renderTurnTakingReport, type TurnTakingReportInput } from "./report.js";
import { WINDOW_MS } from "./score.js";
import { clipSummary, sweepBargeIn, sweepEndOfTurn, type ClipInput } from "./sweep.js";

const HEADING = "## End of turn: policy with the text rule";
const POINTS_HEADING = "### Text rule at each labeled pause and each turn end";
const SWEEP_HEADING = "### Policy sweep";
const POINTS_HEADER = "| Clip | Point | Transcript | Rule | Score |";
const POINTS_ALIGN = "|---|---|---|---|---:|";
const SWEEP_HEADER =
  "| Detector | completeSilenceMs | incompleteSilenceMs | Pauses cut | Turns cut | In-label cutoffs | Wait median (ms) | Wait p90 (ms) | Wait n | Median change (ms) | Missed ends |";
const SWEEP_ALIGN = "|---|---:|---:|---|---|---:|---:|---:|---:|---:|---:|";
const LIMIT_LINES = [
  "- The policy sweep uses the label text as the transcript. A live STT gives a partial transcript later, and its words and punctuation can be different.",
  "- A person typed the punctuation of the labels, and the text rule reads it.",
  "- The policy is not in the server runtime. The server uses the fixed wait.",
];

function label(index: number, startMs: number, endMs: number, text = `label_${index}`): VadLabel {
  return { index, startMs, endMs, text };
}

function probabilitiesOf(voiced: readonly (readonly [number, number])[], windowCount: number): number[] {
  return Array.from({ length: windowCount }, (_, k) => {
    const start = k * WINDOW_MS;
    return voiced.some(([from, to]) => start < to && start + WINDOW_MS > from) ? 0.9 : 0.05;
  });
}

/** The clip PAUSE_CLIP of report.test.ts. */
const PAUSE_CLIP: ClipInput = {
  id: "pause",
  background: "room",
  durationMs: 250 * WINDOW_MS,
  truth: buildClipTruth({ turns: [[1, 2]] }, [label(1, 1024, 2016), label(2, 2816, 3808)], []),
  probabilities: probabilitiesOf(
    [
      [1024, 2016],
      [2816, 3808],
    ],
    250,
  ),
};

function inputOf(clips: readonly ClipInput[]): TurnTakingReportInput {
  return {
    command: "pnpm eval:turn-taking --write",
    modelFile: "apps/server/src/assets/models/silero_vad.onnx",
    modelSha256Prefix: "0123456789abcdef",
    clips: clips.map(clipSummary),
    endOfTurn: sweepEndOfTurn(clips),
    bargeIn: sweepBargeIn(clips),
    turnPolicy: sweepTurnPolicy(clips),
    textRulePoints: textRulePoints(clips),
  };
}

const REPORT = renderTurnTakingReport(inputOf([PAUSE_CLIP]));
const LINES = REPORT.split("\n");

/** The lines of the new section, up to the next line that starts with "## ". */
function sectionLines(lines: readonly string[]): string[] {
  const start = lines.indexOf(HEADING);
  if (start < 0) {
    return [];
  }
  const next = lines.findIndex((line, i) => i > start && line.startsWith("## "));
  return lines.slice(start, next < 0 ? lines.length : next);
}

describe("report (locked): the section of the policy with the text rule", () => {
  const section = sectionLines(LINES);

  it("is between the labeled pauses and the barge-in rule, with its 2 subheadings and 2 table headers", () => {
    const at = LINES.indexOf(HEADING);
    expect(LINES.filter((line) => line === HEADING)).toHaveLength(1);
    expect(at).toBeGreaterThan(LINES.indexOf("## Labeled pauses"));
    expect(at).toBeLessThan(LINES.indexOf("## Barge-in: client rule"));
    for (const line of [POINTS_HEADING, SWEEP_HEADING, POINTS_HEADER, POINTS_ALIGN, SWEEP_HEADER, SWEEP_ALIGN]) {
      expect(section.filter((candidate) => candidate === line), line).toHaveLength(1);
    }
    expect(section.indexOf(POINTS_HEADING)).toBeLessThan(section.indexOf(POINTS_HEADER));
    expect(section.indexOf(SWEEP_HEADING)).toBeLessThan(section.indexOf(SWEEP_HEADER));
  });

  it("has the sample-size lines from row 0 and the sentence that selects no value", () => {
    expect(section).toContain("- Policy sweep: labeled pauses (pauses cut): Warning: n = 1. Do not use this rate for a decision.");
    expect(section).toContain("- Policy sweep: turns (turns cut, wait): Warning: n = 1. Do not use this rate for a decision.");
    expect(section).toContain("- This sweep selects no production value.");
  });

  it("names the code, the transcript rule and the values that do not change", () => {
    const prose = section.filter((line) => !line.startsWith("|")).join("\n");
    for (const text of [
      "decideEndOfTurn",
      "apps/server/src/vad/turn-policy.ts",
      "scoreTurnText",
      "apps/server/src/pipeline/turn-text-rule.ts",
      "No STT runs.",
      "none (fixed wait)",
      "endSilenceMs",
      "550",
      "completeThreshold",
      "0.7",
      "incompleteThreshold",
      "0.3",
      "offsetThreshold",
      "0.35",
      "100",
    ]) {
      expect(prose, text).toContain(text);
    }
  });

  it("has one text-rule row for each point, in the sequence of the input", () => {
    const rows = section.filter((line) => line.startsWith("| pause | "));
    expect(rows).toEqual([
      "| pause | pause 1 to 2 | label_1 | no_rule | 0.5 |",
      "| pause | end of turn 1 | label_1 label_2 | no_rule | 0.5 |",
    ]);
  });

  it("has the fixed row and 12 text-rule rows, with n in each rate", () => {
    expect(section).toContain(
      "| none (fixed wait) | 550 | 550 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 0 | 576 | 576 | 1 | 0 | 0 |",
    );
    expect(section.filter((line) => line.startsWith("| none (fixed wait) | "))).toHaveLength(1);
    const textRows = section.filter((line) => line.startsWith("| text rule | "));
    expect(textRows).toHaveLength(12);
    expect(textRows.map((line) => line.split(" | ").slice(1, 3).join(","))).toEqual([
      "256,768",
      "256,1024",
      "256,1536",
      "256,2048",
      "384,768",
      "384,1024",
      "384,1536",
      "384,2048",
      "448,768",
      "448,1024",
      "448,1536",
      "448,2048",
    ]);
  });

  it("marks no row of the section as the default, and keeps exactly 2 default rows in the report", () => {
    expect(section.filter((line) => line.startsWith("|") && line.includes("(default)"))).toEqual([]);
    expect(LINES.filter((line) => line.includes("(default)") && line.startsWith("| "))).toHaveLength(2);
  });

  it("writes a pipe in a transcript as \\|", () => {
    const clip: ClipInput = {
      ...PAUSE_CLIP,
      truth: buildClipTruth({ turns: [[1, 2]] }, [label(1, 1024, 2016, "a|b"), label(2, 2816, 3808, "c")], []),
    };
    const lines = renderTurnTakingReport(inputOf([clip])).split("\n");
    expect(lines).toContain("| pause | pause 1 to 2 | a\\|b | no_rule | 0.5 |");
  });

  it("gives n = 0 when the policy sweep is empty", () => {
    const lines = renderTurnTakingReport({ ...inputOf([PAUSE_CLIP]), turnPolicy: [], textRulePoints: [] }).split("\n");
    expect(lines).toContain("- Policy sweep: labeled pauses (pauses cut): n = 0. The tables show n/a.");
    expect(lines).toContain("- Policy sweep: turns (turns cut, wait): n = 0. The tables show n/a.");
  });
});

describe("report (locked): the limits", () => {
  it("ends the section Limits with the 3 new lines, after the old last line", () => {
    const start = LINES.indexOf("## Limits");
    const limits = LINES.slice(start).filter((line) => line.startsWith("- "));
    expect(limits.slice(-4)).toEqual(["- All clips come from one laptop mic in one room.", ...LIMIT_LINES]);
  });

  it("has only ASCII text and no date", () => {
    expect(REPORT).toMatch(/^[\x20-\x7e\n]*$/);
    expect(REPORT).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });
});
