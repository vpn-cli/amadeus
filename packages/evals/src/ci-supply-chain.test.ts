// Checks of the supply-chain files of the repository: the dependency audit step of ci.yml,
// the Dependabot config and the CodeQL workflow. The test reads the text of the files;
// it uses no YAML package.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const REPO_DIR = path.resolve(PACKAGE_DIR, "..", "..");
const GITHUB_DIR = path.join(REPO_DIR, ".github");
const WORKFLOW_DIR = path.join(GITHUB_DIR, "workflows");

const AUDIT_RUN_LINE = "run: pnpm audit --prod --audit-level high";

function readText(file: string): string {
  return readFileSync(file, "utf8");
}

function trimmedLines(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim());
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/**
 * The trimmed content lines of the block `<key>:` below the top-level block `on:`:
 * the lines after `  <key>:`, to the next line with an indent of 2 or less.
 */
function triggerBlock(lines: readonly string[], key: string): string[] | undefined {
  const onIndex = lines.indexOf("on:");
  if (onIndex < 0) {
    return undefined;
  }
  const start = lines.findIndex((line, index) => index > onIndex && line === `  ${key}:`);
  if (start < 0) {
    return undefined;
  }
  const block: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "" || line.trim().startsWith("#")) {
      continue;
    }
    if (!line.startsWith("   ")) {
      break;
    }
    block.push(line.trim());
  }
  return block;
}

/**
 * The lines of each `- package-ecosystem: <name>` block of dependabot.yml, by name, with
 * their indent: the lines after the block start, to the next block start. Empty lines and
 * comment lines are not included.
 */
function ecosystemBlocks(raw: readonly string[]): Map<string, string[]> {
  const blocks = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of raw) {
    const trimmed = line.trim();
    if (trimmed.startsWith("- package-ecosystem:")) {
      current = [];
      blocks.set(trimmed.slice("- package-ecosystem:".length).trim(), current);
    } else if (current !== undefined && trimmed !== "" && !trimmed.startsWith("#")) {
      current.push(line);
    }
  }
  return blocks;
}

/** The lines of a block from its `    groups:` line to its end. */
function fromGroups(block: readonly string[]): string[] {
  const start = block.indexOf("    groups:");
  return start < 0 ? [] : block.slice(start);
}

describe("the supply-chain files", () => {
  it("(a) ci.yml has one dependency audit step of the production dependencies at the level high", () => {
    const text = readText(path.join(WORKFLOW_DIR, "ci.yml"));
    const runLines = trimmedLines(text).filter((line) => line === AUDIT_RUN_LINE);
    expect(runLines).toHaveLength(1);
    expect(occurrences(text, "pnpm audit")).toBe(1);
  });

  it("(b) dependabot.yml updates npm and github-actions weekly, grouped, with a limit of 2 pull requests", () => {
    const lines = trimmedLines(readText(path.join(GITHUB_DIR, "dependabot.yml")));
    expect(lines).toContain("version: 2");
    const ecosystems = lines
      .filter((line) => line.startsWith("- package-ecosystem:"))
      .map((line) => line.slice("- package-ecosystem:".length).trim());
    expect(ecosystems).toEqual(["npm", "github-actions"]);
    expect(lines.filter((line) => line === "interval: weekly")).toHaveLength(2);
    expect(lines.filter((line) => line === "open-pull-requests-limit: 2")).toHaveLength(2);
    expect(lines.filter((line) => line === "groups:")).toHaveLength(2);
  });

  it("(e) dependabot.yml groups only minor and patch npm updates, ignores npm major updates, and keeps github-actions majors", () => {
    const text = readText(path.join(GITHUB_DIR, "dependabot.yml"));
    const blocks = ecosystemBlocks(text.split(/\r?\n/).map((line) => line.trimEnd()));
    expect([...blocks.keys()]).toEqual(["npm", "github-actions"]);
    expect(fromGroups(blocks.get("npm") ?? [])).toEqual([
      "    groups:",
      "      npm:",
      "        patterns:",
      '          - "*"',
      "        update-types:",
      '          - "minor"',
      '          - "patch"',
      "    ignore:",
      '      - dependency-name: "*"',
      "        update-types:",
      '          - "version-update:semver-major"',
    ]);
    expect(fromGroups(blocks.get("github-actions") ?? [])).toEqual([
      "    groups:",
      "      github-actions:",
      "        patterns:",
      '          - "*"',
    ]);
    expect(occurrences(text, "update-types:")).toBe(2);
    expect(occurrences(text, "ignore:")).toBe(1);
    expect(occurrences(text, "version-update:semver-major")).toBe(1);
  });

  it("(c) codeql.yml scans javascript-typescript on a push and a pull request to main and weekly", () => {
    const raw = readText(path.join(WORKFLOW_DIR, "codeql.yml")).split(/\r?\n/).map((line) => line.trimEnd());
    const lines = raw.map((line) => line.trim());
    expect(lines).toContain("languages: javascript-typescript");
    expect(lines).toContain('- cron: "27 3 * * 1"');
    expect(triggerBlock(raw, "push")).toEqual(["branches:", "- main"]);
    expect(triggerBlock(raw, "pull_request")).toEqual(["branches:", "- main"]);
  });

  it("(d) only the job analyze of codeql.yml has security-events: write", () => {
    const files = readdirSync(WORKFLOW_DIR).filter((name) => name.endsWith(".yml")).sort();
    expect(files).toContain("codeql.yml");
    let total = 0;
    for (const name of files) {
      const text = readText(path.join(WORKFLOW_DIR, name));
      const count = occurrences(text, "security-events");
      total += count;
      if (name !== "codeql.yml") {
        expect(count, `${name} has the text security-events`).toBe(0);
      }
    }
    expect(total).toBe(1);
    const codeqlLines = trimmedLines(readText(path.join(WORKFLOW_DIR, "codeql.yml")));
    const writeIndex = codeqlLines.indexOf("security-events: write");
    expect(writeIndex).toBeGreaterThan(codeqlLines.indexOf("analyze:"));
    expect(codeqlLines.indexOf("analyze:")).toBeGreaterThan(codeqlLines.indexOf("jobs:"));
    expect(codeqlLines.indexOf("jobs:")).toBeGreaterThan(-1);
  });
});
