// Checks of the supply-chain rules of the GitHub workflows: a read-only token, one concurrency
// group for each pull request, and each action pinned to a full commit SHA.
// The test finds the workflow files at run time, so a new workflow file is tested with no change here.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const REPO_DIR = path.resolve(PACKAGE_DIR, "..", "..");
const WORKFLOW_DIR = path.join(REPO_DIR, ".github", "workflows");
const CI_FILE = "ci.yml";

const CONCURRENCY_GROUP = "  group: ci-${{ github.event.pull_request.number || github.run_id }}";
const CONCURRENCY_CANCEL = "  cancel-in-progress: ${{ github.event_name == 'pull_request' }}";

/** A `uses:` key line of a step, with or without the `- ` of a list item. */
const USES_LINE = /^\s*(-\s+)?uses:/;
/** The pin form: `<action>@<40 lower-case hex characters> # v<1 to 3 number parts>` at the end of the line. */
const PINNED_USES = /^\s*(-\s+)?uses: \S+@[0-9a-f]{40} # v\d+(\.\d+){0,2}$/;

function isPinned(line: string): boolean {
  return PINNED_USES.test(line);
}

function workflowFiles(): string[] {
  return readdirSync(WORKFLOW_DIR)
    .filter((name) => name.endsWith(".yml"))
    .sort();
}

function workflowLines(name: string): string[] {
  return readFileSync(path.join(WORKFLOW_DIR, name), "utf8")
    .split(/\r?\n/)
    .map((line) => line.trimEnd());
}

function isContent(line: string): boolean {
  return line.trim() !== "" && !line.trim().startsWith("#");
}

/**
 * The content lines of the top-level block `<key>:`: the lines after the top-level line `<key>:`,
 * to the next top-level line. Empty lines and comment lines are not in the result.
 * The result is undefined if the file has no top-level line `<key>:`.
 */
function topLevelBlock(lines: readonly string[], key: string): string[] | undefined {
  const start = lines.indexOf(`${key}:`);
  if (start < 0) {
    return undefined;
  }
  const block: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!isContent(line)) {
      continue;
    }
    if (!line.startsWith(" ")) {
      break;
    }
    block.push(line);
  }
  return block;
}

describe("the supply-chain rules of the GitHub workflows", () => {
  it("(a) each workflow file has a top-level permissions block with only contents: read", () => {
    const files = workflowFiles();
    expect(files).toContain(CI_FILE);
    for (const name of files) {
      const block = topLevelBlock(workflowLines(name), "permissions");
      expect(block, `${name} has no top-level line "permissions:"`).toBeDefined();
      expect(block, `the top-level permissions block of ${name}`).toEqual(["  contents: read"]);
    }
  });

  it("(b) ci.yml has a top-level concurrency group that cancels only an older run of the same pull request", () => {
    const block = topLevelBlock(workflowLines(CI_FILE), "concurrency");
    expect(block, 'ci.yml has no top-level line "concurrency:"').toBeDefined();
    expect(block).toContain(CONCURRENCY_GROUP);
    expect(block).toContain(CONCURRENCY_CANCEL);
  });

  it("(c) no job of ci.yml has its own permissions key", () => {
    const jobPermissions = workflowLines(CI_FILE).filter((line) => line.startsWith("    permissions:"));
    expect(jobPermissions).toEqual([]);
  });

  it("(d) each uses: line of each workflow file pins the action to a full commit SHA, with the tag in a comment", () => {
    let usesCount = 0;
    for (const name of workflowFiles()) {
      const lines = workflowLines(name);
      lines.forEach((line, index) => {
        if (!USES_LINE.test(line)) {
          return;
        }
        usesCount += 1;
        expect(isPinned(line), `${name}:${index + 1} is not pinned: ${line.trim()}`).toBe(true);
      });
    }
    expect(usesCount).toBeGreaterThan(0);
  });

  it("(e) the pin rule rejects an action with a tag only", () => {
    expect(isPinned("        uses: actions/checkout@v7")).toBe(false);
    expect(isPinned("uses: actions/checkout@v7")).toBe(false);
    // Controls: the rule accepts the pin form and rejects a short or upper-case SHA.
    const hex40 = "0123456789abcdef".repeat(3).slice(0, 40);
    expect(isPinned(`        uses: actions/checkout@${hex40} # v7`)).toBe(true);
    expect(isPinned(`      - uses: actions/checkout@${hex40} # v4.2.1`)).toBe(true);
    expect(isPinned(`        uses: actions/checkout@${hex40.slice(0, 39)} # v7`)).toBe(false);
    expect(isPinned(`        uses: actions/checkout@${hex40.toUpperCase()} # v7`)).toBe(false);
    expect(isPinned(`        uses: actions/checkout@${hex40}`)).toBe(false);
  });
});
