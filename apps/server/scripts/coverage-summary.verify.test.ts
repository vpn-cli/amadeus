import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  COVERAGE_SUMMARY_EXIT_BAD_FILE,
  COVERAGE_SUMMARY_EXIT_OK,
  COVERAGE_SUMMARY_EXIT_USAGE,
  DEFAULT_AUDIO_SUMMARY,
  DEFAULT_PROTOCOL_SUMMARY,
  DEFAULT_SERVER_SUMMARY,
  coveragePercent,
  runCoverageSummaryCli,
  type CoverageSummaryIo,
} from "./coverage-summary.js";

// Locked test of the verifier (run 20261226-0636-cihard, subtask S3). Do not change it.
// It tests the interface text of PART 5 of the subtask: the percent rule, the rows, the text and JSON
// output, and the exit codes. The worker writes its own tests in coverage-summary.test.ts.

type Pair = readonly [covered: number, total: number];

/** One file entry of a Vitest `json-summary` report. */
function entry(statements: Pair, branches: Pair, functions: Pair, lines: Pair) {
  const metric = ([covered, total]: Pair) => ({
    total,
    covered,
    skipped: 0,
    pct: total > 0 ? Math.round((10000 * covered) / total) / 100 : 100,
  });
  return {
    statements: metric(statements),
    branches: metric(branches),
    functions: metric(functions),
    lines: metric(lines),
  };
}

/** The file entries of the server summary, below the folder apps/server/src. */
const SERVER_FILES: Record<string, ReturnType<typeof entry>> = {
  "main.ts": entry([1, 2], [0, 0], [1, 1], [1, 2]),
  "config.ts": entry([3, 4], [1, 2], [0, 1], [3, 4]),
  "abuse/limits.ts": entry([2, 3], [1, 3], [1, 1], [2, 3]),
  "tools/registry.ts": entry([5, 5], [2, 2], [2, 2], [5, 5]),
  "tools/help/corpus.ts": entry([1, 4], [0, 2], [0, 1], [1, 4]),
  "tools-x/a.ts": entry([0, 0], [0, 0], [0, 0], [0, 0]),
};

/** A server summary with keys of the form `<root>apps<sep>server<sep>src<sep><file>`. */
function serverSummary(root: string, sep: "/" | "\\") {
  const out: Record<string, ReturnType<typeof entry>> = {
    // The key `total` is not used: its values do not agree with the files.
    total: entry([1, 1], [1, 1], [1, 1], [1, 1]),
    // A file of apps/server that is not below apps/server/src: it is ignored.
    [`${root}apps${sep}server${sep}scripts${sep}coverage-summary.ts`]: entry([0, 50], [0, 50], [0, 50], [0, 50]),
  };
  for (const [file, value] of Object.entries(SERVER_FILES)) {
    out[`${root}apps${sep}server${sep}src${sep}${file.split("/").join(sep)}`] = value;
  }
  return out;
}

const AUDIO_SUMMARY = {
  total: entry([0, 1], [0, 1], [0, 1], [0, 1]),
  "/home/runner/work/amadeus/amadeus/packages/audio/src/resample.ts": entry([8, 10], [3, 4], [2, 3], [8, 10]),
  "/home/runner/work/amadeus/amadeus/packages/audio/src/index.ts": entry([2, 2], [1, 1], [1, 1], [2, 2]),
};
const PROTOCOL_SUMMARY = {
  total: entry([0, 1], [0, 1], [0, 1], [0, 1]),
  "/home/runner/work/amadeus/amadeus/packages/protocol/src/events.ts": entry([99, 100], [1, 3], [5, 5], [99, 100]),
};

const HEADER = [
  "### Coverage",
  "",
  "| Package or folder | Statements (%) | Branches (%) | Functions (%) | Lines (%) |",
  "| --- | ---: | ---: | ---: | ---: |",
];
const EXPECTED_ROWS = [
  "| apps/server/src | 66.66 | 44.44 | 66.66 | 66.66 |",
  "| apps/server/src/*.ts | 66.66 | 50.00 | 50.00 | 66.66 |",
  "| apps/server/src/abuse | 66.66 | 33.33 | 100.00 | 66.66 |",
  "| apps/server/src/tools | 66.66 | 50.00 | 66.66 | 66.66 |",
  "| apps/server/src/tools-x | 100.00 | 100.00 | 100.00 | 100.00 |",
  "| apps/server/src/tools/help | 25.00 | 0.00 | 0.00 | 25.00 |",
  "| packages/audio | 83.33 | 80.00 | 75.00 | 83.33 |",
  "| packages/protocol | 99.00 | 33.33 | 100.00 | 99.00 |",
];
const EXPECTED_JSON_ROWS = [
  { name: "apps/server/src", statements: 66.66, branches: 44.44, functions: 66.66, lines: 66.66 },
  { name: "apps/server/src/*.ts", statements: 66.66, branches: 50, functions: 50, lines: 66.66 },
  { name: "apps/server/src/abuse", statements: 66.66, branches: 33.33, functions: 100, lines: 66.66 },
  { name: "apps/server/src/tools", statements: 66.66, branches: 50, functions: 66.66, lines: 66.66 },
  { name: "apps/server/src/tools-x", statements: 100, branches: 100, functions: 100, lines: 100 },
  { name: "apps/server/src/tools/help", statements: 25, branches: 0, functions: 0, lines: 25 },
  { name: "packages/audio", statements: 83.33, branches: 80, functions: 75, lines: 83.33 },
  { name: "packages/protocol", statements: 99, branches: 33.33, functions: 100, lines: 99 },
];
const NOT_MEASURED = "not measured | not measured | not measured | not measured";

interface Captured {
  readonly io: CoverageSummaryIo;
  readonly out: string[];
  readonly err: string[];
}

function capture(cwd: string): Captured {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (text) => out.push(text), stderr: (text) => err.push(text), cwd },
    out,
    err,
  };
}

let dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "coverage-summary-verify-"));
  dirs.push(dir);
  return dir;
}
function writeJson(dir: string, name: string, value: unknown): string {
  const file = join(dir, name);
  writeFileSync(file, JSON.stringify(value));
  return file;
}
/** Writes the 3 summaries and returns the 3 options with absolute paths. */
function fixture(sep: "/" | "\\" = "/"): { dir: string; args: string[] } {
  const dir = tempDir();
  const root = sep === "/" ? "/home/runner/work/amadeus/amadeus/" : "D:\\wt\\cihard\\";
  const server = writeJson(dir, "server.json", serverSummary(root, sep));
  const audio = writeJson(dir, "audio.json", AUDIO_SUMMARY);
  const protocol = writeJson(dir, "protocol.json", PROTOCOL_SUMMARY);
  return { dir, args: [`--server=${server}`, `--audio=${audio}`, `--protocol=${protocol}`] };
}

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

describe("coverage-summary constants", () => {
  it("has the exit codes and the default paths of the interface", () => {
    expect(COVERAGE_SUMMARY_EXIT_OK).toBe(0);
    expect(COVERAGE_SUMMARY_EXIT_BAD_FILE).toBe(1);
    expect(COVERAGE_SUMMARY_EXIT_USAGE).toBe(2);
    expect(DEFAULT_SERVER_SUMMARY).toBe("apps/server/coverage/coverage-summary.json");
    expect(DEFAULT_AUDIO_SUMMARY).toBe("packages/audio/coverage/coverage-summary.json");
    expect(DEFAULT_PROTOCOL_SUMMARY).toBe("packages/protocol/coverage/coverage-summary.json");
  });
});

describe("coveragePercent", () => {
  it("follows the rule of istanbul: rounded down to 2 decimals, and 100 for a total of 0", () => {
    expect(coveragePercent(18893, 20054)).toBe(94.21);
    expect(coveragePercent(2, 3)).toBe(66.66);
    expect(coveragePercent(0, 0)).toBe(100);
    expect(coveragePercent(1, 3)).toBe(33.33);
    expect(coveragePercent(5, 5)).toBe(100);
  });
});

describe("runCoverageSummaryCli", () => {
  it("prints the table with one stdout call, the rows in sequence, and no line feed at the end", () => {
    const { args } = fixture();
    const c = capture(tempDir());
    expect(runCoverageSummaryCli(args, c.io)).toBe(COVERAGE_SUMMARY_EXIT_OK);
    expect(c.err).toEqual([]);
    expect(c.out).toHaveLength(1);
    expect(c.out[0]).toBe([...HEADER, ...EXPECTED_ROWS].join("\n"));
  });

  it("gives the same output for keys with a backslash", () => {
    const slash = capture(tempDir());
    const back = capture(tempDir());
    expect(runCoverageSummaryCli(fixture("/").args, slash.io)).toBe(COVERAGE_SUMMARY_EXIT_OK);
    expect(runCoverageSummaryCli(fixture("\\").args, back.io)).toBe(COVERAGE_SUMMARY_EXIT_OK);
    expect(back.out).toEqual(slash.out);
    expect(back.out[0]).toBe([...HEADER, ...EXPECTED_ROWS].join("\n"));
  });

  it("prints the rows as JSON with --json", () => {
    const { args } = fixture();
    const c = capture(tempDir());
    expect(runCoverageSummaryCli(["--json", ...args], c.io)).toBe(COVERAGE_SUMMARY_EXIT_OK);
    expect(c.err).toEqual([]);
    expect(c.out).toHaveLength(1);
    expect(c.out[0]).toBe(JSON.stringify({ rows: EXPECTED_JSON_ROWS }, null, 2));
  });

  it("starts a relative path from io.cwd", () => {
    const { dir, args } = fixture();
    const relative = capture(dir);
    const absolute = capture(tempDir());
    expect(
      runCoverageSummaryCli(["--server=server.json", "--audio=audio.json", "--protocol=protocol.json"], relative.io),
    ).toBe(COVERAGE_SUMMARY_EXIT_OK);
    expect(runCoverageSummaryCli(args, absolute.io)).toBe(COVERAGE_SUMMARY_EXIT_OK);
    expect(relative.out).toEqual(absolute.out);
  });

  it("has no row apps/server/src/*.ts when no file is directly in src, and uses the last part /apps/server/src/", () => {
    const dir = tempDir();
    const server = writeJson(dir, "server.json", {
      "/a/apps/server/src/old/apps/server/src/abuse/limits.ts": entry([1, 2], [1, 2], [1, 2], [1, 2]),
    });
    const audio = writeJson(dir, "audio.json", AUDIO_SUMMARY);
    const protocol = writeJson(dir, "protocol.json", PROTOCOL_SUMMARY);
    const c = capture(dir);
    expect(runCoverageSummaryCli([`--server=${server}`, `--audio=${audio}`, `--protocol=${protocol}`], c.io)).toBe(
      COVERAGE_SUMMARY_EXIT_OK,
    );
    expect(c.out[0]).toBe(
      [
        ...HEADER,
        "| apps/server/src | 50.00 | 50.00 | 50.00 | 50.00 |",
        "| apps/server/src/abuse | 50.00 | 50.00 | 50.00 | 50.00 |",
        EXPECTED_ROWS[6],
        EXPECTED_ROWS[7],
      ].join("\n"),
    );
  });

  it("gives one row with no values for each summary file that does not exist, and exit code 0", () => {
    const dir = tempDir();
    const { args } = fixture();
    const missing = join(dir, "missing.json");
    const c = capture(dir);
    expect(runCoverageSummaryCli([args[0] ?? "", `--audio=${missing}`, args[2] ?? ""], c.io)).toBe(COVERAGE_SUMMARY_EXIT_OK);
    expect(c.out[0]).toBe([...HEADER, ...EXPECTED_ROWS.slice(0, 6), `| packages/audio | ${NOT_MEASURED} |`, EXPECTED_ROWS[7]].join("\n"));

    const none = capture(dir);
    const files = [`--server=${missing}`, `--audio=${missing}`, `--protocol=${missing}`];
    expect(runCoverageSummaryCli(files, none.io)).toBe(COVERAGE_SUMMARY_EXIT_OK);
    expect(none.err).toEqual([]);
    expect(none.out[0]).toBe(
      [
        ...HEADER,
        `| apps/server/src | ${NOT_MEASURED} |`,
        `| packages/audio | ${NOT_MEASURED} |`,
        `| packages/protocol | ${NOT_MEASURED} |`,
      ].join("\n"),
    );

    const json = capture(dir);
    expect(runCoverageSummaryCli(["--json", ...files], json.io)).toBe(COVERAGE_SUMMARY_EXIT_OK);
    const empty = (name: string) => ({ name, statements: null, branches: null, functions: null, lines: null });
    expect(json.out[0]).toBe(
      JSON.stringify({ rows: [empty("apps/server/src"), empty("packages/audio"), empty("packages/protocol")] }, null, 2),
    );
  });

  it("gives exit code 1, one stderr line that names the file, and no stdout for a file of a wrong form", () => {
    const { args } = fixture();
    const dir = tempDir();
    const bad: Record<string, string> = {
      "not-json.json": "{ this is not JSON",
      "array.json": "[]",
      "no-lines.json": JSON.stringify({
        "/r/apps/server/src/a.ts": {
          statements: { total: 1, covered: 1 },
          branches: { total: 1, covered: 1 },
          functions: { total: 1, covered: 1 },
        },
      }),
    };
    for (const [name, content] of Object.entries(bad)) {
      const file = join(dir, name);
      writeFileSync(file, content);
      for (const option of ["--server", "--audio"]) {
        const others = args.filter((arg) => !arg.startsWith(`${option}=`));
        const c = capture(dir);
        expect(runCoverageSummaryCli([...others, `${option}=${file}`], c.io), `${option}=${name}`).toBe(
          COVERAGE_SUMMARY_EXIT_BAD_FILE,
        );
        expect(c.out, `${option}=${name}`).toEqual([]);
        expect(c.err, `${option}=${name}`).toHaveLength(1);
        expect(c.err[0], `${option}=${name}`).toContain(name);
        expect((c.err[0] ?? "").trimEnd().includes("\n"), `${option}=${name}`).toBe(false);
      }
    }
  });

  it("gives exit code 2 and the usage text on stderr for an option that is not known; --help prints the usage", () => {
    const dir = tempDir();
    const help = capture(dir);
    expect(runCoverageSummaryCli(["--help"], help.io)).toBe(COVERAGE_SUMMARY_EXIT_OK);
    expect(help.err).toEqual([]);
    expect(help.out).toHaveLength(1);
    const usage = help.out[0] ?? "";
    expect(usage.length).toBeGreaterThan(0);

    const unknown = capture(dir);
    expect(runCoverageSummaryCli(["--x"], unknown.io)).toBe(COVERAGE_SUMMARY_EXIT_USAGE);
    expect(unknown.out).toEqual([]);
    expect(unknown.err.join("\n")).toContain(usage);
  });
});
