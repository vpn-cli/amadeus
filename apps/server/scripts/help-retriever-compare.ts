import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { DEFAULT_EMBEDDINGS_MODEL_DIR } from "../src/adapters/embeddings/minilm-files.js";
import { loadMiniLmOnnxEmbeddingsAdapter, MissingEmbeddingsModelError } from "../src/adapters/embeddings/minilm-onnx.js";
import type { EmbeddingsAdapter } from "../src/adapters/types.js";
import { loadHelpCorpus, type HelpCorpus } from "../src/tools/help/corpus.js";
import { createEmbeddingHelpRetriever } from "../src/tools/help/embedding-retriever.js";
import { createLexicalHelpRetriever } from "../src/tools/help/lexical-retriever.js";
import { loadHelpQuerySet, type HelpQuerySet } from "../src/tools/help/query-set.js";
import type { HelpRetriever } from "../src/tools/help/retriever.js";
import {
  formatHelpMs,
  formatHitRate,
  summarizeHelpHits,
  summarizeHelpTimes,
  type HelpHitSummary,
  type HelpQueryResult,
  type HelpTimeSummary,
} from "./help-search/report.js";

/**
 * `pnpm -C apps/server help-retriever-compare`: runs the labeled query set through
 * the lexical help retriever and the embeddings help retriever of the server code.
 * It prints the hit rate at 1 and at 3 and the query time of each retriever.
 * It reads no `.env` file, makes no network call and writes no file. The command
 * loads the model before it measures, so absent model files stop it fast (exit 3).
 * The hit rates never change the exit code.
 */

export const COMPARE_EXIT_OK = 0;
/** A usage error, an input error or a load error of the model that is not an absent file. */
export const COMPARE_EXIT_USAGE = 2;
/** The model files are absent. */
export const COMPARE_EXIT_MODEL_ABSENT = 3;
export const DEFAULT_COMPARE_REPEATS = 50;
const MAX_REPEATS = 1000;
const RESULT_LIMIT = 3;

export interface HelpRetrieverCompareIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** A monotonic clock in ms. */
  readonly now: () => number;
  /** 1 line of text about the machine. */
  readonly machine: string;
  /** YYYY-MM-DD. */
  readonly date: string;
  /** Loads the embeddings adapter from the model folder. Default: the MiniLM ONNX adapter. */
  readonly loadEmbeddingsAdapter?: (modelDir: string) => Promise<EmbeddingsAdapter>;
}

export const COMPARE_USAGE = [
  "Usage: pnpm -C apps/server help-retriever-compare [options]",
  "",
  "Runs the labeled query set of apps/server/config/help through the lexical help retriever",
  "and the embeddings help retriever. For each retriever, it prints the hit rate at 1 and at 3",
  "with n, and the query time (median, p90, n). The command writes no file.",
  "",
  "Options:",
  `  --repeats=<n>       The number of measured searches for each query, 1 to ${MAX_REPEATS} (default ${DEFAULT_COMPARE_REPEATS}).`,
  "  --model-dir=<path>  The folder of the model files. A relative path starts from the repo root.",
  "                      Default: apps/server/models/minilm-l6-v2-int8.",
  "  --help              Print this text.",
  "",
  "Exit codes: 0 the results are printed, 2 a usage, input or model load error, 3 the model files are absent.",
].join("\n");

/** The repo root: 2 folders above apps/server/scripts. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

interface ParsedArgs {
  readonly repeats: number;
  readonly modelDir: string;
  readonly help: boolean;
  readonly problem: string | null;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  let repeats = DEFAULT_COMPARE_REPEATS;
  let modelDir = DEFAULT_EMBEDDINGS_MODEL_DIR;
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
    } else if (arg.startsWith("--repeats=")) {
      const text = arg.slice("--repeats=".length);
      const value = /^[0-9]+$/.test(text) ? Number(text) : Number.NaN;
      if (!Number.isInteger(value) || value < 1 || value > MAX_REPEATS) {
        fail(`The --repeats option needs a whole number from 1 to ${MAX_REPEATS}. Got: ${JSON.stringify(text)}`);
      } else {
        repeats = value;
      }
    } else if (arg.startsWith("--model-dir=")) {
      const text = arg.slice("--model-dir=".length);
      if (text === "") {
        fail("The --model-dir option needs a path.");
      } else {
        modelDir = path.resolve(REPO_ROOT, text);
      }
    } else if (arg.startsWith("-")) {
      fail(`Unknown option: ${arg}`);
    } else {
      fail(`Unknown argument: ${arg}`);
    }
  }
  return { repeats, modelDir, help, problem };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface RetrieverResult {
  readonly name: string;
  readonly minScore: number;
  readonly hits: HelpHitSummary;
  readonly time: HelpTimeSummary;
}

async function measureRetriever(
  retriever: HelpRetriever,
  minScore: number,
  querySet: HelpQuerySet,
  repeats: number,
  io: HelpRetrieverCompareIo,
  signal: AbortSignal,
): Promise<RetrieverResult> {
  const queries = querySet.queries;
  // 1 round with no measurement: it gives the results for the hit rate.
  const results: HelpQueryResult[] = [];
  for (const q of queries) {
    const hits = await retriever.search(q.query, { limit: RESULT_LIMIT, signal });
    results.push({ id: q.id, expected: q.expected, got: hits.map((hit) => hit.article.id) });
  }
  // `repeats` rounds with measurement. One sample is the time of 1 awaited search.
  const samples: number[] = [];
  for (let round = 0; round < repeats; round += 1) {
    for (const q of queries) {
      const start = io.now();
      await retriever.search(q.query, { limit: RESULT_LIMIT, signal });
      const end = io.now();
      samples.push(end - start);
    }
  }
  return { name: retriever.name, minScore, hits: summarizeHelpHits(results), time: summarizeHelpTimes(samples) };
}

function resultLines(r: RetrieverResult): string[] {
  const h = r.hits;
  return [
    `${r.name}: minimum score ${String(r.minScore)}`,
    `${r.name}: hit rate at 1 ${formatHitRate(h.allAt1)}, hit rate at 3 ${formatHitRate(h.allAt3)}, n = ${h.allAt1.n} queries`,
    `${r.name}: queries that expect an article: hit rate at 1 ${formatHitRate(h.articleAt1)}, hit rate at 3 ${formatHitRate(h.articleAt3)}, n = ${h.articleAt1.n} queries`,
    `${r.name}: queries that expect none: hit rate ${formatHitRate(h.none)}, n = ${h.none.n} queries`,
    `${r.name}: query time median ${formatHelpMs(r.time.medianMs)} ms, p90 ${formatHelpMs(r.time.p90Ms)} ms, n = ${r.time.n} searches`,
  ];
}

/** 1 summary line: the hit rates of all queries and the query time. */
function summaryLine(r: RetrieverResult): string {
  return (
    `${r.name}: hit at 1 ${formatHitRate(r.hits.allAt1)}, hit at 3 ${formatHitRate(r.hits.allAt3)}, ` +
    `median ${formatHelpMs(r.time.medianMs)} ms, p90 ${formatHelpMs(r.time.p90Ms)} ms (n = ${r.time.n} searches)`
  );
}

export async function runHelpRetrieverCompareCli(
  argv: readonly string[],
  io: HelpRetrieverCompareIo,
): Promise<number> {
  const args = parseArgs(argv);
  if (args.help) {
    io.stdout(`${COMPARE_USAGE}\n`);
    return COMPARE_EXIT_OK;
  }
  if (args.problem !== null) {
    io.stderr(`${args.problem}\n\n${COMPARE_USAGE}\n`);
    return COMPARE_EXIT_USAGE;
  }

  let corpus: HelpCorpus;
  let querySet: HelpQuerySet;
  try {
    corpus = loadHelpCorpus();
    querySet = loadHelpQuerySet(corpus);
  } catch (err) {
    io.stderr(`Help data error: ${errorMessage(err)}\n`);
    return COMPARE_EXIT_USAGE;
  }

  const load = io.loadEmbeddingsAdapter ?? ((dir: string) => loadMiniLmOnnxEmbeddingsAdapter({ modelDir: dir }));
  let adapter: EmbeddingsAdapter;
  try {
    adapter = await load(args.modelDir);
  } catch (err) {
    if (err instanceof MissingEmbeddingsModelError) {
      io.stderr(`${err.message}\n`);
      return COMPARE_EXIT_MODEL_ABSENT;
    }
    io.stderr(`Embeddings model load error: ${errorMessage(err)}\n`);
    return COMPARE_EXIT_USAGE;
  }

  const signal = new AbortController().signal;
  const lexical = createLexicalHelpRetriever(corpus.articles);
  let minilm;
  try {
    minilm = await createEmbeddingHelpRetriever(corpus.articles, adapter, { signal });
  } catch (err) {
    io.stderr(`Embeddings help retriever error: ${errorMessage(err)}\n`);
    return COMPARE_EXIT_USAGE;
  }

  const lexicalResult = await measureRetriever(lexical, lexical.params.minScore, querySet, args.repeats, io, signal);
  const minilmResult = await measureRetriever(minilm, minilm.minScore, querySet, args.repeats, io, signal);

  const h = lexicalResult.hits;
  const lines = [
    `Help retriever comparison: ${corpus.articles.length} articles, ${querySet.queries.length} queries (${h.articleAt1.n} expect an article, ${h.none.n} expect none)`,
    ...resultLines(lexicalResult),
    ...resultLines(minilmResult),
    summaryLine(lexicalResult),
    summaryLine(minilmResult),
    `Machine: ${io.machine}`,
    `Date: ${io.date}`,
  ];
  io.stdout(lines.map((line) => `${line}\n`).join(""));
  return COMPARE_EXIT_OK;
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
  const nodeIo: HelpRetrieverCompareIo = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    now: () => performance.now(),
    machine: machineLine(),
    date: new Date().toISOString().slice(0, 10),
  };
  process.exitCode = await runHelpRetrieverCompareCli(process.argv.slice(2), nodeIo);
}
