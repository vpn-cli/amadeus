import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GetSessionResponseSchema } from "@amadeus/protocol";
import { z } from "zod";
import { type BenchRunArtifact, buildPooledBenchReport } from "../src/metrics/bench-report.js";
import {
  DEFAULT_LATENCY_CHECKS,
  LatencyGateInputError,
  type LatencyBaseline,
  type LatencyCheck,
  type LatencyStats,
  compareLatency,
  latencyStatsFromPooled,
  parseLatencyBaseline,
  parseLatencyStats,
  renderLatencyGateText,
  serializeLatencyJson,
} from "../src/metrics/latency-gate.js";

export interface LatencyGateIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** The directory that a relative path option starts from. */
  readonly cwd: string;
  readonly repoRoot: string;
  readonly readText: (file: string) => Promise<string>;
  readonly writeText: (file: string, text: string) => Promise<void>;
  /** File names in a directory. An `ENOENT` error means that the directory does not exist. */
  readonly listDir: (dir: string) => Promise<readonly string[]>;
}

export const LATENCY_GATE_EXIT_OK = 0;
/** The gate failed, or `--write-baseline` refused runs with a problem. */
export const LATENCY_GATE_EXIT_FAIL = 1;
/** A usage error or an input error. */
export const LATENCY_GATE_EXIT_USAGE = 2;

export const BASELINE_RELATIVE_PATH = "docs/latency-baseline.json";
export const SNAPSHOT_RELATIVE_PATH = "docs/latency-snapshot.json";
export const BENCH_OUT_RELATIVE_DIR = "handoff/out";
const BENCH_FILE_PATTERN = /^latency-bench-.*\.json$/;
const DEFAULT_RUN_COUNT = 3;

export const LATENCY_GATE_USAGE = [
  "Usage: pnpm bench:gate [options]",
  "",
  "Compares the pooled stats of bench runs with the latency baseline.",
  "",
  "Options:",
  `  --baseline=<path>     The baseline file (default: ${BASELINE_RELATIVE_PATH}).`,
  `  --runs=<a.json,...>   The bench artifacts to pool (default: the last ${DEFAULT_RUN_COUNT} ${BENCH_OUT_RELATIVE_DIR}/latency-bench-*.json files).`,
  "  --snapshot=<path>     Compare a stats file, not bench artifacts.",
  `  --write-snapshot      After the comparison, write ${SNAPSHOT_RELATIVE_PATH}. Not written if a run has a problem.`,
  "  --write-baseline      Write the stats of the runs into the baseline file. Keep its checks.",
  "  --help                Print this text.",
  "",
  "Exit codes: 0 the gate passes (or the baseline was written), 1 the gate fails, 2 a usage or input error.",
].join("\n");

const BenchManifestClipSchema = z.object({
  index: z.number().int(),
  file: z.string(),
  text: z.string(),
  synthesisText: z.string(),
  expectedClass: z.enum(["plain", "tool"]),
  expectedOrderId: z.string().nullable(),
  gapAfterMs: z.number(),
  durationMs: z.number(),
});

const BenchManifestSchema = z.object({
  version: z.number().int(),
  voice: z.string(),
  agentVoice: z.string(),
  sampleRate: z.number(),
  channels: z.number(),
  encoding: z.string(),
  leadSilenceMs: z.number(),
  clips: z.array(BenchManifestClipSchema),
});

const TurnGroqQueueTimesSchema = z.object({
  initialMs: z.number().nullable(),
  followUpMs: z.number().nullable(),
  allMs: z.array(z.number()),
});

/** The artifact that `pnpm bench` writes (`apps/web/e2e/bench.e2e.ts`). */
const BenchRunArtifactSchema = z.object({
  version: z.literal(1),
  runId: z.string().min(1),
  timestampIso: z.string(),
  sessionId: z.string(),
  endReason: z.string().nullable(),
  bargeInCount: z.number().int().nonnegative(),
  manifest: BenchManifestSchema,
  session: GetSessionResponseSchema,
  groqQueueTimesByTurn: z.record(z.string(), TurnGroqQueueTimesSchema),
});

interface ParsedArgs {
  readonly baseline: string | null;
  readonly runs: readonly string[] | null;
  readonly snapshot: string | null;
  readonly writeSnapshot: boolean;
  readonly writeBaseline: boolean;
  readonly help: boolean;
  readonly problem: string | null;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  let baseline: string | null = null;
  let runs: string[] | null = null;
  let snapshot: string | null = null;
  let writeSnapshot = false;
  let writeBaseline = false;
  let help = false;
  let problem: string | null = null;
  const fail = (text: string): void => {
    problem ??= text;
  };
  const value = (arg: string, name: string): string => {
    const text = arg.slice(name.length + 1);
    if (text === "") {
      fail(`The ${name} option needs a value.`);
    }
    return text;
  };

  for (const arg of argv) {
    if (arg === "--") {
      continue;
    }
    if (arg === "--help") {
      help = true;
    } else if (arg === "--write-snapshot") {
      writeSnapshot = true;
    } else if (arg === "--write-baseline") {
      writeBaseline = true;
    } else if (arg.startsWith("--baseline=")) {
      baseline = value(arg, "--baseline");
    } else if (arg.startsWith("--snapshot=")) {
      snapshot = value(arg, "--snapshot");
    } else if (arg.startsWith("--runs=")) {
      runs = value(arg, "--runs")
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item !== "");
      if (runs.length === 0) {
        fail("The --runs option needs one or more files.");
      }
    } else if (arg.startsWith("--")) {
      fail(`Unknown option "${arg}".`);
    } else {
      fail(`Unexpected argument "${arg}".`);
    }
  }

  if (snapshot !== null && runs !== null) {
    fail("Use --runs or --snapshot, not both.");
  }
  if (snapshot !== null && (writeSnapshot || writeBaseline)) {
    fail("--write-snapshot and --write-baseline need bench runs, not --snapshot.");
  }
  if (writeSnapshot && writeBaseline) {
    fail("Use --write-snapshot or --write-baseline, not both.");
  }
  return { baseline, runs, snapshot, writeSnapshot, writeBaseline, help, problem };
}

function isNotFound(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { readonly code?: unknown }).code === "ENOENT"
  );
}

async function readJson(io: LatencyGateIo, file: string): Promise<unknown> {
  const text = await io.readText(file);
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    throw new LatencyGateInputError(
      `${file}: not valid JSON (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
}

/** The first 16 hex characters of the SHA-256 of the manifest, as `JSON.parse` returns it. */
export function benchFixtureId(rawManifest: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(rawManifest))
    .digest("hex")
    .slice(0, 16);
}

interface LoadedRun {
  readonly file: string;
  readonly artifact: BenchRunArtifact;
  readonly fixtureId: string;
  readonly promptVersion: string;
}

async function loadRun(io: LatencyGateIo, file: string): Promise<LoadedRun> {
  const raw = await readJson(io, file);
  const parsed = BenchRunArtifactSchema.safeParse(raw);
  if (!parsed.success) {
    throw new LatencyGateInputError(
      `${file}: not a valid bench artifact.`,
      parsed.error.issues.map(
        (issue) =>
          `${issue.path.length > 0 ? issue.path.map((part) => String(part)).join(".") : "(root)"}: ${issue.message}`,
      ),
    );
  }
  const promptVersion = parsed.data.session.session.config.prompt_version;
  return {
    file,
    artifact: parsed.data,
    fixtureId: benchFixtureId((raw as { readonly manifest: unknown }).manifest),
    promptVersion: typeof promptVersion === "string" && promptVersion !== "" ? promptVersion : "unknown",
  };
}

async function selectRunFiles(
  io: LatencyGateIo,
  explicit: readonly string[] | null,
): Promise<string[]> {
  if (explicit !== null) {
    return explicit.map((file) => path.resolve(io.cwd, file));
  }
  const dir = path.resolve(io.repoRoot, BENCH_OUT_RELATIVE_DIR);
  let names: readonly string[];
  try {
    names = await io.listDir(dir);
  } catch (err) {
    if (!isNotFound(err)) {
      throw err;
    }
    names = [];
  }
  return names
    .filter((name) => BENCH_FILE_PATTERN.test(name))
    .sort()
    .slice(-DEFAULT_RUN_COUNT)
    .map((name) => path.join(dir, name));
}

interface CurrentRuns {
  readonly stats: LatencyStats;
  readonly runProblems: readonly string[];
}

async function loadCurrentRuns(io: LatencyGateIo, files: readonly string[]): Promise<CurrentRuns> {
  const runs: LoadedRun[] = [];
  for (const file of files) {
    runs.push(await loadRun(io, file));
  }
  const pooled = buildPooledBenchReport(runs.map((run) => run.artifact));
  const runProblems = pooled.runs
    .filter((run) => run.status === "FAILED")
    .map((run) => `${run.runId}: ${run.failureReasons.join("; ")}`);
  const fixtureIds = [...new Set(runs.map((run) => run.fixtureId))];
  if (fixtureIds.length > 1) {
    runProblems.push(
      `The runs use ${fixtureIds.length} different fixtures: ${runs.map((run) => `${run.artifact.runId}=${run.fixtureId}`).join(", ")}.`,
    );
  }
  const stats = latencyStatsFromPooled(pooled, {
    fixtureId: runs[0]?.fixtureId ?? "",
    promptVersions: runs.map((run) => run.promptVersion),
  });
  return { stats, runProblems };
}

async function readBaselineOrNull(io: LatencyGateIo, file: string): Promise<LatencyBaseline | null> {
  let raw: unknown;
  try {
    raw = await readJson(io, file);
  } catch (err) {
    if (isNotFound(err)) {
      return null;
    }
    throw err;
  }
  try {
    return parseLatencyBaseline(raw);
  } catch (err) {
    if (err instanceof LatencyGateInputError) {
      throw new LatencyGateInputError(`${file}: ${err.message}`);
    }
    throw err;
  }
}

async function run(argv: readonly string[], io: LatencyGateIo): Promise<number> {
  const args = parseArgs(argv);
  if (args.help) {
    io.stdout(LATENCY_GATE_USAGE);
    return LATENCY_GATE_EXIT_OK;
  }
  if (args.problem !== null) {
    io.stderr(`${args.problem}\n\n${LATENCY_GATE_USAGE}`);
    return LATENCY_GATE_EXIT_USAGE;
  }

  const baselinePath =
    args.baseline === null
      ? path.resolve(io.repoRoot, BASELINE_RELATIVE_PATH)
      : path.resolve(io.cwd, args.baseline);

  let current: CurrentRuns;
  if (args.snapshot !== null) {
    const snapshotPath = path.resolve(io.cwd, args.snapshot);
    const raw = await readJson(io, snapshotPath);
    try {
      current = { stats: parseLatencyStats(raw), runProblems: [] };
    } catch (err) {
      if (err instanceof LatencyGateInputError) {
        throw new LatencyGateInputError(`${snapshotPath}: ${err.message}`);
      }
      throw err;
    }
    io.stdout(`Snapshot: ${snapshotPath}`);
  } else {
    const files = await selectRunFiles(io, args.runs);
    if (files.length === 0) {
      io.stderr(
        `No latency-bench-*.json file in ${path.resolve(io.repoRoot, BENCH_OUT_RELATIVE_DIR)}. Run pnpm bench first, or give --runs=<a.json,b.json,c.json> or --snapshot=<file>.`,
      );
      return LATENCY_GATE_EXIT_USAGE;
    }
    current = await loadCurrentRuns(io, files);
    io.stdout(`Runs: ${files.map((file) => path.basename(file)).join(", ")}`);
  }

  const oldBaseline = await readBaselineOrNull(io, baselinePath);

  if (args.writeBaseline) {
    if (current.runProblems.length > 0) {
      io.stderr(
        [
          `The baseline was not written, because the runs have problems:`,
          ...current.runProblems.map((problem) => `Problem: ${problem}`),
        ].join("\n"),
      );
      return LATENCY_GATE_EXIT_FAIL;
    }
    const checks: readonly LatencyCheck[] = oldBaseline?.checks ?? DEFAULT_LATENCY_CHECKS;
    const baseline: LatencyBaseline = { ...current.stats, checks: [...checks] };
    await io.writeText(baselinePath, serializeLatencyJson(baseline));
    io.stdout(
      `Wrote ${baselinePath} with ${checks.length} checks (${oldBaseline === null ? "default checks" : "checks of the old file"}).`,
    );
    io.stdout(renderLatencyGateText(compareLatency(baseline, current.stats), baseline, current.stats));
    return LATENCY_GATE_EXIT_OK;
  }

  if (oldBaseline === null) {
    io.stderr(`No baseline file at ${baselinePath}. Run pnpm bench:gate --write-baseline first, or give --baseline=<file>.`);
    return LATENCY_GATE_EXIT_USAGE;
  }

  const result = compareLatency(oldBaseline, current.stats, current.runProblems);
  io.stdout(renderLatencyGateText(result, oldBaseline, current.stats));

  if (args.writeSnapshot) {
    const snapshotPath = path.resolve(io.repoRoot, SNAPSHOT_RELATIVE_PATH);
    if (current.runProblems.length > 0) {
      io.stderr(`The snapshot was not written, because the runs have problems.`);
    } else {
      await io.writeText(snapshotPath, serializeLatencyJson(current.stats));
      io.stdout(`Wrote ${snapshotPath}.`);
    }
  }
  return result.passed ? LATENCY_GATE_EXIT_OK : LATENCY_GATE_EXIT_FAIL;
}

/** Runs the latency gate command and returns the exit code. */
export async function runLatencyGateCli(
  argv: readonly string[],
  io: LatencyGateIo,
): Promise<number> {
  try {
    return await run(argv, io);
  } catch (err) {
    if (err instanceof LatencyGateInputError) {
      io.stderr(err.message);
      return LATENCY_GATE_EXIT_USAGE;
    }
    if (isNotFound(err)) {
      io.stderr(`File not found: ${String((err as { readonly path?: unknown }).path ?? err)}`);
      return LATENCY_GATE_EXIT_USAGE;
    }
    throw err;
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

const nodeIo: LatencyGateIo = {
  stdout: (text) => console.log(text),
  stderr: (text) => console.error(text),
  // pnpm sets INIT_CWD to the directory in which the user started the command.
  cwd: process.env.INIT_CWD ?? process.cwd(),
  repoRoot: REPO_ROOT,
  readText: (file) => readFile(file, "utf8"),
  writeText: async (file, text) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text, "utf8");
  },
  listDir: (dir) => readdir(dir),
};

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const selfPath = path.resolve(fileURLToPath(import.meta.url));
const isMain =
  process.platform === "win32"
    ? entryPath.toLowerCase() === selfPath.toLowerCase()
    : entryPath === selfPath;

if (isMain) {
  runLatencyGateCli(process.argv.slice(2), nodeIo).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error("Latency gate failed:", err);
      process.exitCode = LATENCY_GATE_EXIT_USAGE;
    },
  );
}
