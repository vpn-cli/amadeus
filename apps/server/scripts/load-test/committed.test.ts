// Locked test of subtask S6 (run 20261224-0930-loadtest). The verifier wrote it before the measurement.
// It reads the committed run files and the committed report. It uses no timer, no clock, no socket and no process.
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { renderCapacityReport } from "./report.js";
import { PASS_RULE, evaluateStep } from "./rule.js";
import { type LoadTestRun, buildRunResult, parseLoadTestRun } from "./run-file.js";

const RUNS_DIR = fileURLToPath(new URL("../../../../docs/capacity-runs/", import.meta.url));
const REPORT_FILE = fileURLToPath(new URL("../../../../docs/capacity-report.md", import.meta.url));

const runFileNames = readdirSync(RUNS_DIR)
  .filter((name) => name.endsWith(".json"))
  .sort();

function loadRuns(): LoadTestRun[] {
  return runFileNames.map((name) => parseLoadTestRun(JSON.parse(readFileSync(`${RUNS_DIR}/${name}`, "utf8")), name));
}

describe("committed capacity runs", () => {
  it("the repo has 2 or more run files", () => {
    expect(runFileNames.length).toBeGreaterThanOrEqual(2);
  });

  it("each run file parses and has the pass rule of the code", () => {
    for (const [i, run] of loadRuns().entries()) {
      expect(run.rule, runFileNames[i]).toEqual(PASS_RULE);
      expect(`${run.name}.json`).toBe(runFileNames[i]);
    }
  });

  it("each step verdict is equal to evaluateStep of its stats", () => {
    for (const run of loadRuns()) {
      expect(run.steps.length, run.name).toBeGreaterThanOrEqual(1);
      for (const step of run.steps) {
        const verdict = evaluateStep(step.stats, run.rule);
        expect(step.passed, `${run.name} calls=${step.calls}`).toBe(verdict.passed);
        expect(
          step.failures.map((failure) => failure.code),
          `${run.name} calls=${step.calls}`,
        ).toEqual(verdict.failures.map((failure) => failure.code));
        expect(step.stats.calls, `${run.name} calls=${step.calls}`).toBe(step.calls);
      }
    }
  });

  it("the result of each run is equal to buildRunResult of its steps", () => {
    for (const run of loadRuns()) expect(run.result, run.name).toEqual(buildRunResult(run.config.plan, run.steps));
  });

  it("each run took 900000 ms or less", () => {
    for (const run of loadRuns()) expect(run.durationMs, run.name).toBeLessThanOrEqual(900000);
  });

  it("docs/capacity-report.md is equal to the render of the run files", () => {
    expect(readFileSync(REPORT_FILE, "utf8")).toBe(renderCapacityReport(loadRuns()));
  });
});
