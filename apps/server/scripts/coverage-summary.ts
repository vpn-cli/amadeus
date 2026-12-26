import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * `pnpm -C apps/server exec tsx scripts/coverage-summary.ts`: reads the `json-summary`
 * coverage reports of apps/server, packages/audio and packages/protocol, and prints one
 * Markdown table (statements, branches, functions and lines in percent). The CI job `ci`
 * appends the table to $GITHUB_STEP_SUMMARY. The script makes no network call.
 */

export const COVERAGE_SUMMARY_EXIT_OK = 0;
/** A summary file exists, but it is not a coverage summary. */
export const COVERAGE_SUMMARY_EXIT_BAD_FILE = 1;
/** An option that is not known. */
export const COVERAGE_SUMMARY_EXIT_USAGE = 2;

/** The default paths start from the repo root. */
export const DEFAULT_SERVER_SUMMARY = "apps/server/coverage/coverage-summary.json";
export const DEFAULT_AUDIO_SUMMARY = "packages/audio/coverage/coverage-summary.json";
export const DEFAULT_PROTOCOL_SUMMARY = "packages/protocol/coverage/coverage-summary.json";

export interface CoverageSummaryIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** The directory that a relative path of an option starts from. */
  readonly cwd: string;
}

export const COVERAGE_SUMMARY_USAGE = [
  "Usage: pnpm -C apps/server exec tsx scripts/coverage-summary.ts [options]",
  "",
  "Prints one Markdown table with the coverage of apps/server/src (all files, the files directly",
  "in src, and each folder), packages/audio and packages/protocol. It reads the json-summary",
  "reports of Vitest. A report that does not exist gives a row with 'not measured'.",
  "",
  "Options:",
  `  --server=<file>     The apps/server report (default: ${DEFAULT_SERVER_SUMMARY}).`,
  `  --audio=<file>      The packages/audio report (default: ${DEFAULT_AUDIO_SUMMARY}).`,
  `  --protocol=<file>   The packages/protocol report (default: ${DEFAULT_PROTOCOL_SUMMARY}).`,
  "  --json              Print the rows as JSON.",
  "  --help              Print this text.",
  "",
  "A relative path of an option starts from the current directory. The default paths start from the repo root.",
  "Exit codes: 0 the table is printed, 1 a report is not a coverage summary, 2 an option is not known.",
].join("\n");

const METRICS = ["statements", "branches", "functions", "lines"] as const;
type Metric = (typeof METRICS)[number];

interface Count {
  covered: number;
  total: number;
}
type Counts = Record<Metric, Count>;
/** The file entries of one summary (the key `total` removed). */
type FileEntries = ReadonlyMap<string, Counts>;

export interface CoverageRow {
  readonly name: string;
  readonly statements: number | null;
  readonly branches: number | null;
  readonly functions: number | null;
  readonly lines: number | null;
}

const SERVER_ROW = "apps/server/src";
const SERVER_TOP_FILES_ROW = "apps/server/src/*.ts";
const AUDIO_ROW = "packages/audio";
const PROTOCOL_ROW = "packages/protocol";
const SERVER_SRC_PART = "/apps/server/src/";

/**
 * The percent rule of istanbul: rounded down to 2 decimals, and 100 for a total of 0.
 * Examples: (18893, 20054) gives 94.21; (2, 3) gives 66.66; (0, 0) gives 100.
 */
export function coveragePercent(covered: number, total: number): number {
  return total > 0 ? Math.floor((1000 * 100 * covered) / total / 10) / 100 : 100;
}

function emptyCounts(): Counts {
  return {
    statements: { covered: 0, total: 0 },
    branches: { covered: 0, total: 0 },
    functions: { covered: 0, total: 0 },
    lines: { covered: 0, total: 0 },
  };
}

function addCounts(sum: Counts, add: Counts): void {
  for (const metric of METRICS) {
    sum[metric].covered += add[metric].covered;
    sum[metric].total += add[metric].total;
  }
}

function rowOf(name: string, counts: Counts | null): CoverageRow {
  const value = (metric: Metric): number | null =>
    counts === null ? null : coveragePercent(counts[metric].covered, counts[metric].total);
  return {
    name,
    statements: value("statements"),
    branches: value("branches"),
    functions: value("functions"),
    lines: value("lines"),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is Count {
  return (
    isRecord(value) &&
    typeof value.total === "number" &&
    Number.isFinite(value.total) &&
    typeof value.covered === "number" &&
    Number.isFinite(value.covered)
  );
}

function toCounts(value: unknown): Counts | null {
  if (!isRecord(value)) return null;
  const counts = emptyCounts();
  for (const metric of METRICS) {
    const count = value[metric];
    if (!isCount(count)) return null;
    counts[metric] = { covered: count.covered, total: count.total };
  }
  return counts;
}

type ReadResult =
  | { readonly kind: "missing" }
  | { readonly kind: "ok"; readonly entries: FileEntries }
  | { readonly kind: "bad"; readonly reason: string };

function readSummary(file: string): ReadResult {
  if (!existsSync(file)) return { kind: "missing" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { kind: "bad", reason: "the file is not JSON" };
  }
  if (!isRecord(parsed)) return { kind: "bad", reason: "the file is not a JSON object" };
  const entries = new Map<string, Counts>();
  for (const [key, value] of Object.entries(parsed)) {
    if (key === "total") continue;
    const counts = toCounts(value);
    if (counts === null) {
      return {
        kind: "bad",
        reason: "a file entry has no total and covered numbers for statements, branches, functions and lines",
      };
    }
    entries.set(key, counts);
  }
  return { kind: "ok", entries };
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function serverRows(entries: FileEntries | null): CoverageRow[] {
  if (entries === null) return [rowOf(SERVER_ROW, null)];
  const all = emptyCounts();
  let topFiles: Counts | null = null;
  const folders = new Map<string, Counts>();
  for (const [key, counts] of entries) {
    const file = key.replace(/\\/g, "/");
    const at = file.lastIndexOf(SERVER_SRC_PART);
    if (at < 0) continue;
    const parts = file.slice(at + SERVER_SRC_PART.length).split("/");
    addCounts(all, counts);
    if (parts.length === 1) {
      topFiles ??= emptyCounts();
      addCounts(topFiles, counts);
    }
    for (let depth = 1; depth < parts.length; depth += 1) {
      const name = `${SERVER_ROW}/${parts.slice(0, depth).join("/")}`;
      let sum = folders.get(name);
      if (sum === undefined) {
        sum = emptyCounts();
        folders.set(name, sum);
      }
      addCounts(sum, counts);
    }
  }
  const rows = [rowOf(SERVER_ROW, all)];
  if (topFiles !== null) rows.push(rowOf(SERVER_TOP_FILES_ROW, topFiles));
  for (const name of [...folders.keys()].sort(compareCodeUnits)) {
    rows.push(rowOf(name, folders.get(name) ?? emptyCounts()));
  }
  return rows;
}

function packageRow(name: string, entries: FileEntries | null): CoverageRow {
  if (entries === null) return rowOf(name, null);
  const sum = emptyCounts();
  for (const counts of entries.values()) addCounts(sum, counts);
  return rowOf(name, sum);
}

/** Renders the rows as a Markdown table, with no line feed at the end. */
export function renderCoverageTable(rows: readonly CoverageRow[]): string {
  const cell = (value: number | null): string => (value === null ? "not measured" : value.toFixed(2));
  return [
    "### Coverage",
    "",
    "| Package or folder | Statements (%) | Branches (%) | Functions (%) | Lines (%) |",
    "| --- | ---: | ---: | ---: | ---: |",
    ...rows.map(
      (row) =>
        `| ${row.name} | ${cell(row.statements)} | ${cell(row.branches)} | ${cell(row.functions)} | ${cell(row.lines)} |`,
    ),
  ].join("\n");
}

/** The repo root: 3 folders above apps/server/scripts. */
function repoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

interface ParsedArgs {
  readonly json: boolean;
  readonly help: boolean;
  readonly server: string | null;
  readonly audio: string | null;
  readonly protocol: string | null;
  readonly problem: string | null;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  let json = false;
  let help = false;
  const files: Record<"server" | "audio" | "protocol", string | null> = {
    server: null,
    audio: null,
    protocol: null,
  };
  for (const arg of argv) {
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--help") {
      help = true;
      continue;
    }
    const match = /^--(server|audio|protocol)=(.+)$/.exec(arg);
    const option = match?.[1] as "server" | "audio" | "protocol" | undefined;
    const value = match?.[2];
    if (option === undefined || value === undefined) {
      return { json, help, ...files, problem: `Unknown option: ${arg}` };
    }
    files[option] = value;
  }
  return { json, help, ...files, problem: null };
}

export function runCoverageSummaryCli(argv: readonly string[], io: CoverageSummaryIo): number {
  const args = parseArgs(argv);
  if (args.problem !== null) {
    io.stderr(`${args.problem}\n\n${COVERAGE_SUMMARY_USAGE}`);
    return COVERAGE_SUMMARY_EXIT_USAGE;
  }
  if (args.help) {
    io.stdout(COVERAGE_SUMMARY_USAGE);
    return COVERAGE_SUMMARY_EXIT_OK;
  }
  const root = repoRoot();
  const resolve = (option: string | null, fallback: string): string =>
    option === null ? path.resolve(root, fallback) : path.resolve(io.cwd, option);
  const files = {
    server: resolve(args.server, DEFAULT_SERVER_SUMMARY),
    audio: resolve(args.audio, DEFAULT_AUDIO_SUMMARY),
    protocol: resolve(args.protocol, DEFAULT_PROTOCOL_SUMMARY),
  };
  const entries: Record<keyof typeof files, FileEntries | null> = { server: null, audio: null, protocol: null };
  for (const key of ["server", "audio", "protocol"] as const) {
    const result = readSummary(files[key]);
    if (result.kind === "bad") {
      io.stderr(`Not a coverage summary (${result.reason}): ${files[key]}`);
      return COVERAGE_SUMMARY_EXIT_BAD_FILE;
    }
    entries[key] = result.kind === "ok" ? result.entries : null;
  }
  const rows = [
    ...serverRows(entries.server),
    packageRow(AUDIO_ROW, entries.audio),
    packageRow(PROTOCOL_ROW, entries.protocol),
  ];
  io.stdout(args.json ? JSON.stringify({ rows }, null, 2) : renderCoverageTable(rows));
  return COVERAGE_SUMMARY_EXIT_OK;
}

const nodeIo: CoverageSummaryIo = {
  stdout: (text) => console.log(text),
  stderr: (text) => console.error(text),
  // pnpm sets INIT_CWD to the directory in which the user started the command.
  cwd: process.env.INIT_CWD ?? process.cwd(),
};

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const selfPath = path.resolve(fileURLToPath(import.meta.url));
const isMain =
  process.platform === "win32" ? entryPath.toLowerCase() === selfPath.toLowerCase() : entryPath === selfPath;

if (isMain) {
  process.exitCode = runCoverageSummaryCli(process.argv.slice(2), nodeIo);
}
