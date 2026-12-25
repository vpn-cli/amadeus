import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { HELP_ARTICLES_PATH, loadHelpCorpus, type HelpCorpus } from "../src/tools/help/corpus.js";
import { createLexicalHelpRetriever } from "../src/tools/help/lexical-retriever.js";
import { HELP_QUERIES_PATH, loadHelpQuerySet, type HelpQuerySet } from "../src/tools/help/query-set.js";
import {
  renderHelpSearchReport,
  renderHelpSearchSummary,
  summarizeHelpHits,
  summarizeHelpTimes,
  type HelpQueryResult,
  type HelpSearchReportInput,
} from "./help-search/report.js";

/**
 * `pnpm -C apps/server help-search-report`: measures the lexical help retriever on
 * the labeled query set. It prints the hit rate at 1 and at 3 and the retrieval time.
 * With --write or --out, it also writes the report. It reads no `.env` file and makes
 * no network call. The hit rates never change the exit code.
 */

export const HELP_SEARCH_REPORT_EXIT_OK = 0;
/** A usage error or an input error. */
export const HELP_SEARCH_REPORT_EXIT_USAGE = 2;
export const DEFAULT_HELP_SEARCH_REPORT_FILE = "docs/help-search-report.md";
export const DEFAULT_HELP_SEARCH_REPEATS = 50;
const MAX_REPEATS = 1000;
const RESULT_LIMIT = 3;

export interface HelpSearchReportIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** A monotonic clock in ms. */
  readonly now: () => number;
  /** The root folder: --write and a relative --out path start from it. */
  readonly rootDir: string;
  /** 1 line of text about the machine. */
  readonly machine: string;
  /** YYYY-MM-DD. */
  readonly date: string;
}

export const HELP_SEARCH_REPORT_USAGE = [
  "Usage: pnpm -C apps/server help-search-report [options]",
  "",
  "Measures the lexical help retriever on the labeled query set of apps/server/config/help.",
  "It prints the hit rate at 1 and at 3 with n, and the retrieval time (median, p90, n).",
  "With no --write and no --out, the command writes no file.",
  "",
  "Options:",
  `  --write          Write the report to ${DEFAULT_HELP_SEARCH_REPORT_FILE}, from the root folder.`,
  "  --out=<path>     Write the report to <path>. A relative path starts from the root folder.",
  `  --repeats=<n>    The number of measured searches for each query, 1 to ${MAX_REPEATS} (default ${DEFAULT_HELP_SEARCH_REPEATS}).`,
  "  --help           Print this text.",
  "",
  "Exit codes: 0 the results are printed, 2 a usage or input error.",
].join("\n");

/** The repo root: 2 folders above apps/server/scripts. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

interface ParsedArgs {
  readonly write: boolean;
  readonly out: string | null;
  readonly repeats: number;
  readonly help: boolean;
  readonly problem: string | null;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  let write = false;
  let out: string | null = null;
  let repeats = DEFAULT_HELP_SEARCH_REPEATS;
  let help = false;
  let problem: string | null = null;
  const fail = (text: string): void => {
    problem ??= text;
  };

  for (const arg of argv) {
    if (arg === "--") {
      // pnpm can give a "--" before the options of the script.
      continue;
    }
    if (arg === "--help") {
      help = true;
    } else if (arg === "--write") {
      write = true;
    } else if (arg.startsWith("--out=")) {
      out = arg.slice("--out=".length);
      if (out === "") fail("The --out option needs a path.");
    } else if (arg.startsWith("--repeats=")) {
      const text = arg.slice("--repeats=".length);
      const value = /^[0-9]+$/.test(text) ? Number(text) : Number.NaN;
      if (!Number.isInteger(value) || value < 1 || value > MAX_REPEATS) {
        fail(`The --repeats option needs a whole number from 1 to ${MAX_REPEATS}. Got: ${JSON.stringify(text)}`);
      } else {
        repeats = value;
      }
    } else if (arg.startsWith("-")) {
      fail(`Unknown option: ${arg}`);
    } else {
      fail(`Unknown argument: ${arg}`);
    }
  }
  if (write && out !== null) {
    fail("Give --write or --out, not both.");
  }
  return { write, out, repeats, help, problem };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A path relative to the repo root, with forward slashes. */
function repoPath(file: string): string {
  return path.relative(REPO_ROOT, file).split(path.sep).join("/");
}

export async function runHelpSearchReportCli(
  argv: readonly string[],
  io: HelpSearchReportIo,
): Promise<number> {
  const args = parseArgs(argv);
  if (args.help) {
    io.stdout(`${HELP_SEARCH_REPORT_USAGE}\n`);
    return HELP_SEARCH_REPORT_EXIT_OK;
  }
  if (args.problem !== null) {
    io.stderr(`${args.problem}\n\n${HELP_SEARCH_REPORT_USAGE}\n`);
    return HELP_SEARCH_REPORT_EXIT_USAGE;
  }

  let corpus: HelpCorpus;
  let querySet: HelpQuerySet;
  try {
    corpus = loadHelpCorpus();
    querySet = loadHelpQuerySet(corpus);
  } catch (err) {
    io.stderr(`Help data error: ${errorMessage(err)}\n`);
    return HELP_SEARCH_REPORT_EXIT_USAGE;
  }

  const retriever = createLexicalHelpRetriever(corpus.articles);
  const signal = new AbortController().signal;
  const queries = querySet.queries;

  // 1 round with no measurement: it gives the results for the hit rate.
  const results: HelpQueryResult[] = [];
  for (const q of queries) {
    const hits = await retriever.search(q.query, { limit: RESULT_LIMIT, signal });
    results.push({ id: q.id, expected: q.expected, got: hits.map((hit) => hit.article.id) });
  }
  // `repeats` rounds with measurement. One sample is the time of 1 awaited search.
  const samples: number[] = [];
  for (let round = 0; round < args.repeats; round += 1) {
    for (const q of queries) {
      const start = io.now();
      await retriever.search(q.query, { limit: RESULT_LIMIT, signal });
      const end = io.now();
      samples.push(end - start);
    }
  }

  const input: HelpSearchReportInput = {
    corpusFile: repoPath(HELP_ARTICLES_PATH),
    queryFile: repoPath(HELP_QUERIES_PATH),
    articleCount: corpus.articles.length,
    queryCount: queries.length,
    retriever: { name: retriever.name, ...retriever.params },
    hits: summarizeHelpHits(results),
    time: summarizeHelpTimes(samples),
    repeats: args.repeats,
    date: io.date,
    machine: io.machine,
  };

  const shownPath = args.write ? DEFAULT_HELP_SEARCH_REPORT_FILE : args.out;
  if (shownPath !== null) {
    const file = path.resolve(io.rootDir, shownPath);
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, renderHelpSearchReport(input), "utf8");
    } catch (err) {
      io.stderr(`Report write error: ${errorMessage(err)}\n`);
      return HELP_SEARCH_REPORT_EXIT_USAGE;
    }
  }

  const written = shownPath === null ? "" : `Report written: ${shownPath}\n`;
  io.stdout(renderHelpSearchSummary(input) + written);
  return HELP_SEARCH_REPORT_EXIT_OK;
}

/** 1 line of printable ASCII: the Node.js version, the platform, the architecture and the model of CPU 1. */
function machineLine(): string {
  const cpu = os.cpus()[0]?.model ?? "unknown CPU";
  const text = `Node.js ${process.version}, ${os.platform()}, ${os.arch()}, ${cpu}`;
  return text.replace(/[^\x20-\x7e]/g, "?").replace(/\s+/g, " ").trim();
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const selfPath = path.resolve(fileURLToPath(import.meta.url));
const isMain =
  process.platform === "win32"
    ? entryPath.toLowerCase() === selfPath.toLowerCase()
    : entryPath === selfPath;

if (isMain) {
  const nodeIo: HelpSearchReportIo = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    now: () => performance.now(),
    rootDir: REPO_ROOT,
    machine: machineLine(),
    date: new Date().toISOString().slice(0, 10),
  };
  process.exitCode = await runHelpSearchReportCli(process.argv.slice(2), nodeIo);
}
