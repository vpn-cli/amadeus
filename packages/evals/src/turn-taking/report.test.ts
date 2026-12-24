import type { VadLabel } from "@amadeus/server/src/adapters/fakes/fake-vad.js";
import { describe, expect, it } from "vitest";
import { buildClipTruth } from "./manifest.js";
import { sweepTurnPolicy, textRulePoints } from "./policy-sweep.js";
import { formatCount, formatPerMinute, formatRate, renderTurnTakingReport, type TurnTakingReportInput } from "./report.js";
import { WINDOW_MS } from "./score.js";
import { clipSummary, sweepBargeIn, sweepEndOfTurn, type ClipInput, type ClipSummary } from "./sweep.js";

function label(index: number, startMs: number, endMs: number, text = `label_${index}`): VadLabel {
  return { index, startMs, endMs, text };
}

function probabilitiesOf(voiced: readonly (readonly [number, number])[], windowCount: number): number[] {
  return Array.from({ length: windowCount }, (_, k) => {
    const start = k * WINDOW_MS;
    return voiced.some(([from, to]) => start < to && start + WINDOW_MS > from) ? 0.9 : 0.05;
  });
}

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

describe("renderTurnTakingReport", () => {
  it("has the title, the command, the model and the sections", () => {
    expect(LINES[0]).toBe("# Turn-taking report");
    expect(REPORT).toContain("run `pnpm eval:turn-taking --write`");
    expect(REPORT).toContain("`apps/server/src/assets/models/silero_vad.onnx` (Silero VAD v6.3). SHA-256 prefix: `0123456789abcdef`.");
    for (const heading of [
      "## Data",
      "## Sample size",
      "## Terms",
      "## End of turn: server segmenter",
      "### offsetThreshold 0.2",
      "### offsetThreshold 0.35",
      "### offsetThreshold 0.5",
      "## Labeled pauses",
      "## Barge-in: client rule",
      "## Limits",
    ]) {
      expect(LINES).toContain(heading);
    }
  });

  it("has the table headers", () => {
    expect(LINES).toContain(
      "| Clip | Background | Duration (s) | Speech labels | Turns | Labeled pauses | Acks | Events |",
    );
    expect(LINES).toContain(
      "| endSilenceMs | Effective (ms) | Pauses cut | Turns cut | In-label cutoffs | Wait median (ms) | Wait p90 (ms) | Wait n | Median change (ms) | Missed ends | Server false onsets |",
    );
    expect(LINES).toContain(
      "| Positive threshold | minSpeechMs | Turns hit | Onset delay median (ms) | Onset delay p90 (ms) | Acks with a trigger | Events: cough | Events: throat | Events: breath | Events: laugh | Events: echo | Events: noise | False triggers per min: room | False triggers per min: noise | False triggers per min: cough | False triggers per min: echo |",
    );
  });

  it("has the data rows and the totals", () => {
    expect(LINES).toContain("| pause | room | 8.00 | 2 | 1 | 1 | 0 | 0 |");
    expect(LINES).toContain("| Total |  | 8.00 | 2 | 1 | 1 | 0 | 0 |");
  });

  it("marks the default rows", () => {
    expect(LINES).toContain(
      "| 550 (default) | 576 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/1 | 0 | 576 | 576 | 1 | 0 | 0 | 0 |",
    );
    expect(LINES.filter((line) => line.includes("(default)") && line.startsWith("| "))).toHaveLength(2);
    expect(LINES.find((line) => line.startsWith("| 0.65 | 96 (default) |"))).toBe(
      "| 0.65 | 96 (default) | 1/1 | 96 | 96 | n/a | n/a | n/a | n/a | n/a | n/a | n/a | 0.00 | n/a | n/a | n/a |",
    );
  });

  it("gives the change of the wait median against the default row", () => {
    expect(LINES.find((line) => line.startsWith("| 1024 | 1024 |"))).toContain("| 1024 | 1 | +448 |");
    expect(LINES.find((line) => line.startsWith("| 256 | 256 |"))).toBeDefined();
  });

  it("gives the labeled-pause table with the smallest endSilenceMs that does not cut the pause", () => {
    expect(LINES).toContain("| pause | 1 to 2 | 800 | yes | 896 |");
  });

  it("gives a warning line for each rate with n < 20, and n/a for n = 0", () => {
    expect(LINES).toContain("- Labeled pauses (pauses cut): Warning: n = 1. Do not use this rate for a decision.");
    expect(LINES).toContain(
      "- Turns (turns cut, wait, turns hit, onset delay): Warning: n = 1. Do not use this rate for a decision.",
    );
    expect(LINES).toContain("- Acks (acks with a trigger): n = 0. The tables show n/a.");
    expect(LINES).toContain("- Events of the kind cough (events with a trigger): n = 0. The tables show n/a.");
  });

  it("gives no warning for n = 20 or more", () => {
    const clips: ClipSummary[] = [
      { id: "big", background: "room", durationMs: 60_000, speechLabels: 40, turns: 20, pauses: 25, acks: 0, events: 0 },
    ];
    const lines = renderTurnTakingReport({ ...inputOf([]), clips }).split("\n");

    expect(lines).toContain("- Labeled pauses (pauses cut): n = 25.");
    expect(lines).toContain("- Turns (turns cut, wait, turns hit, onset delay): n = 20.");
    expect(lines).toContain("No labeled pause.");
  });

  it("gives the same text for two renders of the same input", () => {
    expect(renderTurnTakingReport(inputOf([PAUSE_CLIP]))).toBe(REPORT);
  });

  it("has no date and no time of day", () => {
    expect(REPORT).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(REPORT).not.toMatch(/\d{2}:\d{2}:\d{2}/);
  });

  it("ends with one newline and has only ASCII text", () => {
    expect(REPORT.endsWith("\n")).toBe(true);
    expect(REPORT.endsWith("\n\n")).toBe(false);
    expect(REPORT).toMatch(/^[\x20-\x7e\n]*$/);
  });
});

describe("renderTurnTakingReport: the section of the policy with the text rule", () => {
  const heading = "## End of turn: policy with the text rule";

  it("puts the section after the labeled pauses and before the barge-in rule", () => {
    expect(LINES).toContain(heading);
    expect(LINES.indexOf(heading)).toBeGreaterThan(LINES.indexOf("## Labeled pauses"));
    expect(LINES.indexOf(heading)).toBeLessThan(LINES.indexOf("## Barge-in: client rule"));
  });

  it("has the 2 subheadings and the 2 table headers", () => {
    expect(LINES).toContain("### Text rule at each labeled pause and each turn end");
    expect(LINES).toContain("### Policy sweep");
    expect(LINES).toContain("| Clip | Point | Transcript | Rule | Score |");
    expect(LINES).toContain(
      "| Detector | completeSilenceMs | incompleteSilenceMs | Pauses cut | Turns cut | In-label cutoffs | Wait median (ms) | Wait p90 (ms) | Wait n | Median change (ms) | Missed ends |",
    );
  });

  it("gives the text rule at the labeled pause and at the turn end", () => {
    expect(LINES).toContain("| pause | pause 1 to 2 | label_1 | no_rule | 0.5 |");
    expect(LINES).toContain("| pause | end of turn 1 | label_1 label_2 | no_rule | 0.5 |");
  });

  it("gives the fixed wait in row 0, then 12 rows of the text rule", () => {
    expect(LINES).toContain(
      "| none (fixed wait) | 550 | 550 | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 1/1 (100.0%, 95% CI 20.7% to 100.0%) | 0 | 576 | 576 | 1 | 0 | 0 |",
    );
    expect(LINES.filter((line) => line.startsWith("| text rule | "))).toHaveLength(12);
  });

  it("gives the sample size of the policy sweep and selects no production value", () => {
    expect(LINES).toContain("- Policy sweep: labeled pauses (pauses cut): Warning: n = 1. Do not use this rate for a decision.");
    expect(LINES).toContain("- Policy sweep: turns (turns cut, wait): Warning: n = 1. Do not use this rate for a decision.");
    expect(LINES).toContain("- This sweep selects no production value.");
  });

  it("adds the 3 limits of the policy sweep at the end of the section Limits", () => {
    expect(LINES.slice(-4)).toEqual([
      "- The policy sweep uses the label text as the transcript. A live STT gives a partial transcript later, and its words and punctuation can be different.",
      "- A person typed the punctuation of the labels, and the text rule reads it.",
      "- The policy is not in the server runtime. The server uses the fixed wait.",
      "",
    ]);
  });
});

describe("cell formats", () => {
  it("formats a rate with its Wilson interval, and n/a for n = 0", () => {
    expect(formatRate(6, 30)).toBe("6/30 (20.0%, 95% CI 9.5% to 37.3%)");
    expect(formatRate(0, 0)).toBe("n/a");
  });

  it("formats a count, and n/a for n = 0", () => {
    expect(formatCount(2, 6)).toBe("2/6");
    expect(formatCount(0, 0)).toBe("n/a");
  });

  it("formats the triggers per minute, and n/a for no background time", () => {
    expect(formatPerMinute(1, 30_000)).toBe("2.00");
    expect(formatPerMinute(0, 0)).toBe("n/a");
  });
});
