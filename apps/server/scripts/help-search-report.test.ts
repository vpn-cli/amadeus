import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadHelpCorpus } from "../src/tools/help/corpus.js";
import { loadHelpQuerySet } from "../src/tools/help/query-set.js";
import { runHelpSearchReportCli, type HelpSearchReportIo } from "./help-search-report.js";

const COMMITTED_REPORT = fileURLToPath(new URL("../../../docs/help-search-report.md", import.meta.url));
const QUERY_COUNT = loadHelpQuerySet(loadHelpCorpus()).queries.length;

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "help-search-report-test-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** An io object with a clock that adds 0.25 ms for each call. */
function testIo(rootDir: string) {
  let t = 0;
  const out: string[] = [];
  const err: string[] = [];
  const io: HelpSearchReportIo = {
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    now: () => {
      t += 0.25;
      return t;
    },
    rootDir,
    machine: "test machine",
    date: "2026-12-25",
  };
  const lines = (): string[] => out.join("").split("\n").filter((line) => line !== "");
  return { io, out, err, lines };
}

/** The lines outside the part from '## Retrieval time' to the line before '## Limits'. */
function linesOutsideTimePart(text: string): string[] {
  const lines = text.split("\n");
  const start = lines.indexOf("## Retrieval time");
  const end = lines.indexOf("## Limits");
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  return [...lines.slice(0, start), ...lines.slice(end)];
}

describe("runHelpSearchReportCli", () => {
  it("prints the 6 result lines with --repeats=2 and writes no file", async () => {
    const root = tempDir();
    const { io, out, err, lines } = testIo(root);
    expect(await runHelpSearchReportCli(["--repeats=2"], io)).toBe(0);
    expect(err).toEqual([]);
    expect(out.every((chunk) => chunk.endsWith("\n"))).toBe(true);
    const got = lines();
    expect(got).toHaveLength(6);
    expect(got[0]).toMatch(/^Help search: [0-9]+ articles, [0-9]+ queries /);
    expect(got[1]).toMatch(/^Hit rate at 1: [0-9]+[.][0-9] % [(][0-9]+ of [0-9]+[)], n = [0-9]+ queries$/);
    expect(got[2]).toMatch(/^Hit rate at 3: [0-9]+[.][0-9] % [(][0-9]+ of [0-9]+[)], n = [0-9]+ queries$/);
    expect(got[3]).toMatch(/^Queries that expect an article: /);
    expect(got[4]).toMatch(/^Queries that expect none: /);
    expect(got[5]).toBe(`Retrieval time: median 0.250 ms, p90 0.250 ms, n = ${2 * QUERY_COUNT} searches`);
    expect(readdirSync(root)).toEqual([]);
  });

  it("with --write, writes docs/help-search-report.md below the root folder", async () => {
    const root = tempDir();
    const { io, lines } = testIo(root);
    expect(await runHelpSearchReportCli(["--write", "--repeats=1"], io)).toBe(0);
    expect(lines().at(-1)).toBe("Report written: docs/help-search-report.md");
    expect(existsSync(join(root, "docs", "help-search-report.md"))).toBe(true);
  });

  it("with --out=<relative path>, makes the parent folder below the root folder", async () => {
    const root = tempDir();
    const { io, lines } = testIo(root);
    expect(await runHelpSearchReportCli(["--out=a/b/report.md", "--repeats=1"], io)).toBe(0);
    expect(lines().at(-1)).toBe("Report written: a/b/report.md");
    expect(existsSync(join(root, "a", "b", "report.md"))).toBe(true);
  });

  it.each([
    [["--bogus"]],
    [["--repeats=0"]],
    [["--repeats=1001"]],
    [["--repeats=1.5"]],
    [["--repeats="]],
    [["--out="]],
    [["--write", "--out=x.md"]],
    [["extra"]],
  ])("gives exit code 2 and writes no file for %j", async (argv) => {
    const root = tempDir();
    const { io, out, err } = testIo(root);
    expect(await runHelpSearchReportCli(argv, io)).toBe(2);
    expect(err.join("").length).toBeGreaterThan(0);
    expect(out).toEqual([]);
    expect(readdirSync(root)).toEqual([]);
  });

  it("--help gives exit code 0 and names --write, --out and --repeats", async () => {
    const root = tempDir();
    const { io, out } = testIo(root);
    expect(await runHelpSearchReportCli(["--help"], io)).toBe(0);
    const text = out.join("");
    for (const option of ["--write", "--out", "--repeats"]) expect(text).toContain(option);
    expect(text).not.toMatch(/^Hit rate/m);
    expect(readdirSync(root)).toEqual([]);
  });

  it("the committed report agrees with the committed data and the retriever", async () => {
    const root = tempDir();
    const { io } = testIo(root);
    expect(await runHelpSearchReportCli(["--out=report.md", "--repeats=1"], io)).toBe(0);
    const fresh = linesOutsideTimePart(readFileSync(join(root, "report.md"), "utf8"));
    const committed = linesOutsideTimePart(readFileSync(COMMITTED_REPORT, "utf8"));
    expect(committed).toHaveLength(fresh.length);
    fresh.forEach((line, index) => {
      expect(committed[index], `line ${index + 1} outside the time part`).toBe(line);
    });
  });
});
