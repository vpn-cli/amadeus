// Locked test of run 20261226-0636-keyless, subtask S1: the demo script data file and its loader.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extractOrderIdsFromUserText } from "../../pipeline/order-intent.js";
import { SEEDED_ORDERS } from "../../tools/order-status.js";
import {
  DEMO_SCRIPT_MAX_LINES,
  DEMO_SCRIPT_MIN_LINES,
  DEMO_SCRIPT_PATH,
  loadDemoScript,
  parseDemoScript,
} from "./demo-script.js";

const EXPECTED_LINES = [
  "Hello. I need help with an order.",
  "What is the status of order 1042?",
  "When will it arrive?",
  "Which carrier has it?",
  "Thank you. That is all.",
];

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "amadeus-demo-script-"));
  tempDirs.push(dir);
  return dir;
}

function errorOf(fn: () => unknown): Error {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(Error);
    return err as Error;
  }
  throw new Error("expected a throw");
}

describe("demo script", () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("has the line limits 4 and 6 and a path below apps/server/config", () => {
    expect(DEMO_SCRIPT_MIN_LINES).toBe(4);
    expect(DEMO_SCRIPT_MAX_LINES).toBe(6);
    expect(path.isAbsolute(DEMO_SCRIPT_PATH)).toBe(true);
    expect(DEMO_SCRIPT_PATH.split(path.sep).slice(-4)).toEqual([
      "apps",
      "server",
      "config",
      "demo-script.json",
    ]);
  });

  it("loads the committed script: version 1 and exactly the 5 lines, in sequence", () => {
    expect(loadDemoScript()).toEqual({ version: 1, lines: EXPECTED_LINES });
    expect(loadDemoScript(DEMO_SCRIPT_PATH)).toEqual({ version: 1, lines: EXPECTED_LINES });
  });

  it("accepts 4 to 6 lines and gives the trimmed lines", () => {
    const line200 = "a".repeat(200);
    expect(parseDemoScript({ version: 1, lines: ["  one  ", "two", "three", "four"] })).toEqual({
      version: 1,
      lines: ["one", "two", "three", "four"],
    });
    expect(
      parseDemoScript({ version: 1, lines: ["1", "2", "3", "4", "5", ` ${line200} `] }).lines,
    ).toEqual(["1", "2", "3", "4", "5", line200]);
  });

  it.each([
    ["null", null],
    ["version 2", { version: 2, lines: EXPECTED_LINES }],
    ["3 lines", { version: 1, lines: EXPECTED_LINES.slice(0, 3) }],
    ["7 lines", { version: 1, lines: [...EXPECTED_LINES, "six", "seven"] }],
    ["a line of spaces only", { version: 1, lines: ["one", "   ", "three", "four"] }],
    ["a line of 201 characters", { version: 1, lines: ["one", "two", "three", "b".repeat(201)] }],
    ["a line that is a number", { version: 1, lines: ["one", "two", "three", 4] }],
  ])("parseDemoScript throws for %s", (_name, raw) => {
    const err = errorOf(() => parseDemoScript(raw));
    expect(err.message.startsWith("Invalid demo script: ")).toBe(true);
  });

  it("loadDemoScript throws for an absent file, and the message names the path", () => {
    const filePath = path.join(tempDir(), "absent.json");
    const err = errorOf(() => loadDemoScript(filePath));
    expect(err.message.startsWith("Invalid demo script")).toBe(true);
    expect(err.message).toContain(filePath);
  });

  it("loadDemoScript throws for a file with bad JSON, and the message names the path", () => {
    const filePath = path.join(tempDir(), "bad.json");
    writeFileSync(filePath, '{"version": 1, "lines": [', "utf8");
    const err = errorOf(() => loadDemoScript(filePath));
    expect(err.message.startsWith("Invalid demo script")).toBe(true);
    expect(err.message).toContain(filePath);
  });

  it("loadDemoScript throws for a valid JSON file with 3 lines, and the message names the path", () => {
    const filePath = path.join(tempDir(), "short.json");
    writeFileSync(filePath, JSON.stringify({ version: 1, lines: ["a", "b", "c"] }), "utf8");
    const err = errorOf(() => loadDemoScript(filePath));
    expect(err.message.startsWith("Invalid demo script")).toBe(true);
    expect(err.message).toContain(filePath);
  });

  it("names the seeded order 1042 only in line 2", () => {
    const lines = loadDemoScript().lines;
    expect(lines.map((line) => extractOrderIdsFromUserText(line))).toEqual([
      [],
      ["1042"],
      [],
      [],
      [],
    ]);
    expect(Object.keys(SEEDED_ORDERS)).toContain("1042");
  });
});
