import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const REPO_DIR = path.resolve(PACKAGE_DIR, "..", "..");
const WORKFLOW_FILE = path.join(REPO_DIR, ".github", "workflows", "ci.yml");
const GATE_SCRIPT = path.join(PACKAGE_DIR, "scripts", "ci-gate.mjs");
const RUN_LINE = "run: node packages/evals/scripts/ci-gate.mjs";
const JOB_LINE = /^ {2}[A-Za-z0-9_-]+:\s*$/;
const STEP_NAME = "      - name:";
const STEP_START = "      - ";

/** The lines of the job `ci`: after the line `  ci:`, to the line before the next job or to the end of the file. */
function ciJobLines(lines: readonly string[]): string[] {
  const start = lines.indexOf("  ci:");
  if (start < 0) {
    return [];
  }
  const next = lines.findIndex((line, index) => index > start && JOB_LINE.test(line));
  return lines.slice(start + 1, next < 0 ? lines.length : next);
}

/** The lines of the step that holds the line `runIndex`: from its `- name:` line to the line before the next step. */
function stepLines(job: readonly string[], runIndex: number): string[] {
  let start = runIndex - 1;
  while (start >= 0 && !(job[start] ?? "").startsWith(STEP_NAME)) {
    start -= 1;
  }
  if (start < 0) {
    return [];
  }
  const next = job.findIndex((line, index) => index > start && line.startsWith(STEP_START));
  return job.slice(start, next < 0 ? job.length : next);
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

describe("the CI workflow", () => {
  it("the job ci starts the eval gate script with node, one time, with no secret", async () => {
    const text = await readFile(WORKFLOW_FILE, "utf8");
    const job = ciJobLines(text.split(/\r?\n/));

    const runIndexes = job.flatMap((line, index) => (line.trim() === RUN_LINE ? [index] : []));
    expect(runIndexes).toHaveLength(1);
    expect(text.split("ci-gate.mjs").length - 1).toBe(1);

    const step = stepLines(job, runIndexes[0] ?? -1);
    expect(step.length).toBeGreaterThan(0);
    const stepText = step.join("\n");
    expect(stepText).not.toContain("secrets.");
    expect(stepText).not.toContain("env:");
    expect(stepText).not.toContain("--filter");
    expect(stepText).not.toContain("--env-file");

    expect(await exists(GATE_SCRIPT)).toBe(true);
  });
});
