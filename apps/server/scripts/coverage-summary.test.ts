import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  COVERAGE_SUMMARY_EXIT_BAD_FILE,
  COVERAGE_SUMMARY_EXIT_OK,
  COVERAGE_SUMMARY_EXIT_USAGE,
  coveragePercent,
  runCoverageSummaryCli,
  type CoverageSummaryIo,
} from "./coverage-summary.js";

type Pair = readonly [covered: number, total: number];

/** One file entry of a Vitest `json-summary` report, with the same pair for each metric. */
function same(pair: Pair) {
  const metric = { covered: pair[0], total: pair[1], skipped: 0, pct: 0 };
  return { statements: metric, branches: metric, functions: metric, lines: metric };
}

let dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "coverage-summary-test-"));
  dirs.push(dir);
  return dir;
}
function writeJson(dir: string, name: string, value: unknown): string {
  const file = join(dir, name);
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  return file;
}

interface Run {
  readonly code: number;
  readonly out: string[];
  readonly err: string[];
}
function run(argv: readonly string[], cwd: string): Run {
  const out: string[] = [];
  const err: string[] = [];
  const io: CoverageSummaryIo = { stdout: (t) => out.push(t), stderr: (t) => err.push(t), cwd };
  return { code: runCoverageSummaryCli(argv, io), out, err };
}

/** The table rows (lines that start with `| ` after the 2 header lines). */
function rows(text: string): string[] {
  return text.split("\n").slice(4);
}

/** Writes a server summary from relative file paths below apps/server/src, and empty package summaries. */
function serverOnly(files: Record<string, Pair>, sep: "/" | "\\" = "/"): { dir: string; args: string[] } {
  const dir = tempDir();
  const root = sep === "/" ? "/r/" : "C:\\r\\";
  const server: Record<string, unknown> = { total: same([0, 99]) };
  for (const [file, pair] of Object.entries(files)) {
    server[`${root}apps${sep}server${sep}src${sep}${file.split("/").join(sep)}`] = same(pair);
  }
  return {
    dir,
    args: [
      `--server=${writeJson(dir, "server.json", server)}`,
      `--audio=${writeJson(dir, "audio.json", { "/r/packages/audio/src/a.ts": same([3, 4]) })}`,
      `--protocol=${writeJson(dir, "protocol.json", { "/r/packages/protocol/src/b.ts": same([1, 1]) })}`,
    ],
  };
}

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

describe("coveragePercent", () => {
  it("gives the 3 examples of the percent rule", () => {
    expect(coveragePercent(18893, 20054)).toBe(94.21);
    expect(coveragePercent(2, 3)).toBe(66.66);
    expect(coveragePercent(0, 0)).toBe(100);
  });
});

describe("runCoverageSummaryCli", () => {
  it("gives the same rows for keys with / and keys with a backslash", () => {
    const files = { "app.ts": [1, 2] as const, "abuse/limits.ts": [3, 4] as const };
    const slash = serverOnly(files, "/");
    const back = serverOnly(files, "\\");
    const a = run(slash.args, slash.dir);
    const b = run(back.args, back.dir);
    expect(a.code).toBe(COVERAGE_SUMMARY_EXIT_OK);
    expect(b.code).toBe(COVERAGE_SUMMARY_EXIT_OK);
    expect(b.out).toEqual(a.out);
  });

  it("sums the files directly in src in the row apps/server/src/*.ts", () => {
    const { dir, args } = serverOnly({ "app.ts": [1, 2], "config.ts": [1, 2], "ws/handler.ts": [4, 4] });
    const result = run(args, dir);
    expect(rows(result.out[0] ?? "")).toEqual([
      "| apps/server/src | 75.00 | 75.00 | 75.00 | 75.00 |",
      "| apps/server/src/*.ts | 50.00 | 50.00 | 50.00 | 50.00 |",
      "| apps/server/src/ws | 100.00 | 100.00 | 100.00 | 100.00 |",
      "| packages/audio | 75.00 | 75.00 | 75.00 | 75.00 |",
      "| packages/protocol | 100.00 | 100.00 | 100.00 | 100.00 |",
    ]);
  });

  it("counts a file 2 folders deep in 2 folder rows", () => {
    const { dir, args } = serverOnly({ "tools/registry.ts": [3, 4], "tools/help/corpus.ts": [0, 4] });
    const result = run(args, dir);
    expect(rows(result.out[0] ?? "").slice(0, 3)).toEqual([
      "| apps/server/src | 37.50 | 37.50 | 37.50 | 37.50 |",
      "| apps/server/src/tools | 37.50 | 37.50 | 37.50 | 37.50 |",
      "| apps/server/src/tools/help | 0.00 | 0.00 | 0.00 | 0.00 |",
    ]);
  });

  it("sorts the folder rows by name in code-unit order", () => {
    const { dir, args } = serverOnly({
      "ws/a.ts": [1, 1],
      "tools-x/a.ts": [1, 1],
      "tools/help/a.ts": [1, 1],
      "Zeta/a.ts": [1, 1],
      "abuse/a.ts": [1, 1],
    });
    const names = rows(run(args, dir).out[0] ?? "").map((line) => line.split(" | ")[0]?.slice(2));
    expect(names).toEqual([
      "apps/server/src",
      "apps/server/src/Zeta",
      "apps/server/src/abuse",
      "apps/server/src/tools",
      "apps/server/src/tools-x",
      "apps/server/src/tools/help",
      "apps/server/src/ws",
      "packages/audio",
      "packages/protocol",
    ]);
  });

  it("prints 'not measured' for a summary file that does not exist, with exit code 0", () => {
    const { dir, args } = serverOnly({ "app.ts": [1, 1] });
    const result = run([args[0] ?? "", args[1] ?? "", `--protocol=${join(dir, "none.json")}`], dir);
    expect(result.code).toBe(COVERAGE_SUMMARY_EXIT_OK);
    expect(result.err).toEqual([]);
    expect(rows(result.out[0] ?? "").at(-1)).toBe(
      "| packages/protocol | not measured | not measured | not measured | not measured |",
    );
  });

  it("prints the rows as JSON with --json, with null for a summary that does not exist", () => {
    const { dir, args } = serverOnly({ "app.ts": [1, 3] });
    const result = run(["--json", args[0] ?? "", `--audio=${join(dir, "none.json")}`, args[2] ?? ""], dir);
    expect(result.code).toBe(COVERAGE_SUMMARY_EXIT_OK);
    expect(result.out).toHaveLength(1);
    expect(JSON.parse(result.out[0] ?? "")).toEqual({
      rows: [
        { name: "apps/server/src", statements: 33.33, branches: 33.33, functions: 33.33, lines: 33.33 },
        { name: "apps/server/src/*.ts", statements: 33.33, branches: 33.33, functions: 33.33, lines: 33.33 },
        { name: "packages/audio", statements: null, branches: null, functions: null, lines: null },
        { name: "packages/protocol", statements: 100, branches: 100, functions: 100, lines: 100 },
      ],
    });
  });

  it("gives exit code 1 for a file that is not a coverage summary", () => {
    const { dir, args } = serverOnly({ "app.ts": [1, 1] });
    const bad = writeJson(dir, "bad-protocol.json", { "/r/packages/protocol/src/b.ts": { statements: 1 } });
    const result = run([args[0] ?? "", args[1] ?? "", `--protocol=${bad}`], dir);
    expect(result.code).toBe(COVERAGE_SUMMARY_EXIT_BAD_FILE);
    expect(result.out).toEqual([]);
    expect(result.err).toHaveLength(1);
    expect(result.err[0]).toContain("bad-protocol.json");
  });

  it("gives exit code 2 for an option that is not known", () => {
    const result = run(["--x"], tempDir());
    expect(result.code).toBe(COVERAGE_SUMMARY_EXIT_USAGE);
    expect(result.out).toEqual([]);
    expect(result.err.join("\n")).toContain("Unknown option: --x");
    expect(result.err.join("\n")).toContain("Usage:");
  });
});
