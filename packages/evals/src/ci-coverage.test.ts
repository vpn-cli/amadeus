// Checks of the coverage steps of the job `coverage` in .github/workflows/ci.yml: one coverage run
// for apps/server, packages/audio and packages/protocol, and one step that writes the coverage
// table to the job summary. The job `ci` must not run the tests of these 3 packages again.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const REPO_DIR = path.resolve(PACKAGE_DIR, "..", "..");
const CI_PATH = path.join(REPO_DIR, ".github", "workflows", "ci.yml");

interface Step {
  readonly name: string;
  readonly run: string | undefined;
  readonly if: string | undefined;
}

/** The lines of a job: from `  <job>:` to the next job key with 2 spaces of indent. */
function jobLines(job: string): string[] {
  const lines = readFileSync(CI_PATH, "utf8").split(/\r?\n/);
  const start = lines.indexOf(`  ${job}:`);
  expect(start, `job ${job}`).toBeGreaterThanOrEqual(0);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^ {2}\S/.test(line) || /^\S/.test(line));
  return end < 0 ? rest : rest.slice(0, end);
}

/** The steps of a job, with the one-line values of `name`, `run` and `if`. */
function jobSteps(job: string): Step[] {
  const steps: { name: string; run: string | undefined; if: string | undefined }[] = [];
  for (const line of jobLines(job)) {
    const name = /^ {6}- name: (.+)$/.exec(line);
    if (name?.[1] !== undefined) {
      steps.push({ name: name[1], run: undefined, if: undefined });
      continue;
    }
    const current = steps.at(-1);
    if (current === undefined) continue;
    const run = /^ {8}run: (.+)$/.exec(line);
    if (run?.[1] !== undefined) current.run = run[1];
    const condition = /^ {8}if: (.+)$/.exec(line);
    if (condition?.[1] !== undefined) current.if = condition[1];
  }
  return steps;
}

function step(name: string): Step {
  const found = jobSteps("coverage").find((s) => s.name === name);
  expect(found, `step ${name}`).toBeDefined();
  return found as Step;
}

describe("ci.yml coverage steps", () => {
  it("has the steps Server coverage, Audio coverage, Protocol coverage and Coverage summary in this sequence", () => {
    const names = jobSteps("coverage").map((s) => s.name);
    const coverage = names.filter((n) => n.includes("overage"));
    expect(coverage).toEqual(["Server coverage", "Audio coverage", "Protocol coverage", "Coverage summary"]);
    const at = names.indexOf("Server coverage");
    expect(names.slice(at, at + 4)).toEqual(coverage);
  });

  it("runs the tests of the job ci without apps/server, packages/audio and packages/protocol", () => {
    const steps = jobSteps("ci");
    expect(steps.filter((s) => s.name.includes("overage"))).toEqual([]);
    const tests = steps.filter((s) => s.run !== undefined && / test$/.test(s.run));
    expect(tests.map((s) => s.run)).toEqual([
      'pnpm -r --filter "!@amadeus/server" --filter "!@amadeus/audio" --filter "!@amadeus/protocol" test',
    ]);
  });

  it("runs the coverage of packages/audio with its config file", () => {
    expect(step("Audio coverage").run).toBe("pnpm -C packages/audio exec vitest run --coverage");
  });

  it("gives each of the 4 protocol thresholds as an integer command option", () => {
    const run = step("Protocol coverage").run ?? "";
    expect(run.startsWith("pnpm -C packages/protocol exec vitest run --coverage ")).toBe(true);
    for (const metric of ["statements", "branches", "functions", "lines"]) {
      expect(run, metric).toMatch(new RegExp(`(^| )--coverage\\.thresholds\\.${metric}=\\d+( |$)`));
    }
    expect(run).toContain("--coverage.reporter=json-summary");
  });

  it("writes the coverage table to $GITHUB_STEP_SUMMARY, also after a failed step", () => {
    const summary = step("Coverage summary");
    expect(summary.run).toContain("$GITHUB_STEP_SUMMARY");
    expect(summary.run).toBe('pnpm -C apps/server exec tsx scripts/coverage-summary.ts | tee -a "$GITHUB_STEP_SUMMARY"');
    expect(summary.if).toBe("${{ !cancelled() }}");
  });
});
