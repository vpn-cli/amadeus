import { z } from "zod";
import type {
  PooledBenchSummary,
  SliceSummary,
  StageStats,
} from "./bench-report.js";

// Pure module: no file access, no timers, no clock. The command in
// apps/server/scripts/latency-gate.ts does the I/O.

/** The 10 stage keys of `SliceSummary`, in its order. */
export const LATENCY_STAGES = [
  "vad_end_ms",
  "stt_final_ms",
  "llm_first_token_ms",
  "first_sentence_ms",
  "tool_ms",
  "ack_audio_ms",
  "tts_first_audio_ms",
  "total_ms",
  "total_client_ms",
  "groq_queue_time_ms",
] as const satisfies readonly Exclude<keyof SliceSummary, "count">[];
export type LatencyStage = (typeof LATENCY_STAGES)[number];

export const LATENCY_SLICES = ["all", "plain", "tool"] as const;
export type LatencySlice = (typeof LATENCY_SLICES)[number];

export const LATENCY_STATS = ["median", "p90"] as const;
export type LatencyStat = (typeof LATENCY_STATS)[number];

export const LATENCY_FILE_VERSION = 1;

const StageStatsSchema = z
  .object({
    n: z.number().int().nonnegative(),
    median: z.number().nonnegative().nullable(),
    p90: z.number().nonnegative().nullable(),
  })
  .strict()
  .refine(
    (s) => (s.n === 0) === (s.median === null) && (s.n === 0) === (s.p90 === null),
    { message: "median and p90 must be null if n is 0, and numbers if n is more than 0" },
  );

const LatencySliceSchema = z
  .object({
    count: z.number().int().nonnegative(),
    vad_end_ms: StageStatsSchema,
    stt_final_ms: StageStatsSchema,
    llm_first_token_ms: StageStatsSchema,
    first_sentence_ms: StageStatsSchema,
    tool_ms: StageStatsSchema,
    ack_audio_ms: StageStatsSchema,
    tts_first_audio_ms: StageStatsSchema,
    total_ms: StageStatsSchema,
    total_client_ms: StageStatsSchema,
    groq_queue_time_ms: StageStatsSchema,
  })
  .strict()
  .superRefine((slice, ctx) => {
    for (const stage of LATENCY_STAGES) {
      if (slice[stage].n > slice.count) {
        ctx.addIssue({
          code: "custom",
          path: [stage, "n"],
          message: `n (${slice[stage].n}) is more than count (${slice.count})`,
        });
      }
    }
  });

const LatencySourceSchema = z
  .object({
    runIds: z.array(z.string().min(1)).min(1),
    totalTurns: z.number().int().nonnegative(),
    passedRuns: z.number().int().nonnegative(),
    failedRuns: z.number().int().nonnegative(),
    fixtureId: z.string().regex(/^[0-9a-f]{16}$/, "must be 16 lowercase hex characters"),
    promptVersions: z.array(z.string().min(1)),
  })
  .strict();

export const LatencyCheckSchema = z
  .object({
    slice: z.enum(LATENCY_SLICES),
    stage: z.enum(LATENCY_STAGES),
    stat: z.enum(LATENCY_STATS),
    absMs: z.number().nonnegative(),
    relPct: z.number().nonnegative(),
    minN: z.number().int().positive(),
    maxMs: z.number().positive().nullable(),
  })
  .strict();

const latencyStatsShape = {
  version: z.literal(LATENCY_FILE_VERSION),
  source: LatencySourceSchema,
  slices: z
    .object({
      all: LatencySliceSchema,
      plain: LatencySliceSchema,
      tool: LatencySliceSchema,
    })
    .strict(),
};

/** The stats of a bench pool (docs/latency-snapshot.json). */
export const LatencyStatsSchema = z.object(latencyStatsShape).strict();

/** The stats of the baseline runs and the list of checks (docs/latency-baseline.json). */
export const LatencyBaselineSchema = z
  .object({
    ...latencyStatsShape,
    checks: z.array(LatencyCheckSchema).min(1),
  })
  .strict();

export type LatencyStageStats = z.infer<typeof StageStatsSchema>;
export type LatencySliceStats = z.infer<typeof LatencySliceSchema>;
export type LatencySource = z.infer<typeof LatencySourceSchema>;
export type LatencyCheck = z.infer<typeof LatencyCheckSchema>;
export type LatencyStats = z.infer<typeof LatencyStatsSchema>;
export type LatencyBaseline = z.infer<typeof LatencyBaselineSchema>;

/** An input file is not valid. The command exits with code 2. */
export class LatencyGateInputError extends Error {
  readonly issues: readonly string[];

  constructor(message: string, issues: readonly string[] = []) {
    super(
      issues.length > 0
        ? `${message}\n${issues.map((issue) => `  - ${issue}`).join("\n")}`
        : message,
    );
    this.name = "LatencyGateInputError";
    this.issues = issues;
  }
}

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const where =
      issue.path.length > 0
        ? issue.path.map((part) => String(part)).join(".")
        : "(root)";
    return `${where}: ${issue.message}`;
  });
}

export function parseLatencyStats(raw: unknown): LatencyStats {
  const parsed = LatencyStatsSchema.safeParse(raw);
  if (!parsed.success) {
    throw new LatencyGateInputError(
      "Not a valid latency stats file.",
      formatIssues(parsed.error),
    );
  }
  return parsed.data;
}

export function parseLatencyBaseline(raw: unknown): LatencyBaseline {
  const parsed = LatencyBaselineSchema.safeParse(raw);
  if (!parsed.success) {
    throw new LatencyGateInputError(
      "Not a valid latency baseline file.",
      formatIssues(parsed.error),
    );
  }
  return parsed.data;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function roundStage(stats: StageStats): LatencyStageStats {
  return {
    n: stats.n,
    median: stats.median === null ? null : round1(stats.median),
    p90: stats.p90 === null ? null : round1(stats.p90),
  };
}

function roundSlice(slice: SliceSummary): LatencySliceStats {
  return {
    count: slice.count,
    vad_end_ms: roundStage(slice.vad_end_ms),
    stt_final_ms: roundStage(slice.stt_final_ms),
    llm_first_token_ms: roundStage(slice.llm_first_token_ms),
    first_sentence_ms: roundStage(slice.first_sentence_ms),
    tool_ms: roundStage(slice.tool_ms),
    ack_audio_ms: roundStage(slice.ack_audio_ms),
    tts_first_audio_ms: roundStage(slice.tts_first_audio_ms),
    total_ms: roundStage(slice.total_ms),
    total_client_ms: roundStage(slice.total_client_ms),
    groq_queue_time_ms: roundStage(slice.groq_queue_time_ms),
  };
}

/**
 * Makes the stats file of a bench pool. Each median and p90 is rounded to 0.1 ms.
 * The key order is fixed, so equal input gives equal JSON bytes.
 */
export function latencyStatsFromPooled(
  pooled: PooledBenchSummary,
  info: { readonly fixtureId: string; readonly promptVersions: readonly string[] },
): LatencyStats {
  return {
    version: LATENCY_FILE_VERSION,
    source: {
      runIds: pooled.runs.map((run) => run.runId),
      totalTurns: pooled.totalTurns,
      passedRuns: pooled.passedRuns,
      failedRuns: pooled.failedRuns,
      fixtureId: info.fixtureId,
      promptVersions: [...new Set(info.promptVersions)].sort(),
    },
    slices: {
      all: roundSlice(pooled.all),
      plain: roundSlice(pooled.plain),
      tool: roundSlice(pooled.tool),
    },
  };
}

/**
 * The default checks. The limit uses the pooled baseline; for example, the first
 * check gives 1227.4 + max(50, 1227.4 x 15 / 100) = 1411.5 ms (n = 60 turns).
 * See docs/latency-gate.md for the reasons of each value.
 */
export const DEFAULT_LATENCY_CHECKS: readonly LatencyCheck[] = [
  { slice: "all", stage: "total_ms", stat: "median", absMs: 50, relPct: 15, minN: 20, maxMs: 1500 },
  { slice: "all", stage: "total_ms", stat: "p90", absMs: 150, relPct: 25, minN: 40, maxMs: null },
  { slice: "all", stage: "total_client_ms", stat: "median", absMs: 50, relPct: 15, minN: 20, maxMs: 1500 },
  { slice: "all", stage: "total_client_ms", stat: "p90", absMs: 150, relPct: 25, minN: 40, maxMs: null },
  { slice: "all", stage: "vad_end_ms", stat: "median", absMs: 20, relPct: 5, minN: 20, maxMs: null },
  { slice: "all", stage: "stt_final_ms", stat: "median", absMs: 30, relPct: 25, minN: 20, maxMs: null },
  { slice: "all", stage: "llm_first_token_ms", stat: "median", absMs: 75, relPct: 35, minN: 20, maxMs: null },
  { slice: "all", stage: "first_sentence_ms", stat: "median", absMs: 5, relPct: 0, minN: 20, maxMs: null },
  { slice: "all", stage: "tts_first_audio_ms", stat: "median", absMs: 30, relPct: 25, minN: 20, maxMs: null },
  { slice: "plain", stage: "total_ms", stat: "median", absMs: 50, relPct: 15, minN: 40, maxMs: null },
  { slice: "tool", stage: "total_ms", stat: "median", absMs: 100, relPct: 30, minN: 12, maxMs: null },
  { slice: "tool", stage: "ack_audio_ms", stat: "median", absMs: 100, relPct: 30, minN: 12, maxMs: null },
  { slice: "tool", stage: "tool_ms", stat: "median", absMs: 200, relPct: 50, minN: 12, maxMs: null },
];

/** tolerance = max(absMs, baseline x relPct / 100). */
export function toleranceMs(
  check: Pick<LatencyCheck, "absMs" | "relPct">,
  baselineValue: number,
): number {
  return Math.max(check.absMs, (baselineValue * check.relPct) / 100);
}

/** limit = baseline + tolerance, and not more than maxMs if maxMs is set. */
export function limitMs(
  check: Pick<LatencyCheck, "absMs" | "relPct" | "maxMs">,
  baselineValue: number,
): number {
  const limit = baselineValue + toleranceMs(check, baselineValue);
  return check.maxMs === null ? limit : Math.min(limit, check.maxMs);
}

/**
 * - `pass`, `improved`: the check ran and did not fail.
 * - `regression`: the current value is more than the limit. This is a failure.
 * - `missing`: the current stats have no value (n = 0). This is a failure.
 * - `low_n`, `no_baseline`: the check did not run ("skipped").
 */
export type LatencyCheckStatus =
  | "pass"
  | "improved"
  | "regression"
  | "missing"
  | "low_n"
  | "no_baseline";

export interface LatencyCheckResult {
  readonly slice: LatencySlice;
  readonly stage: LatencyStage;
  readonly stat: LatencyStat;
  readonly baselineValue: number | null;
  readonly currentValue: number | null;
  readonly currentN: number;
  readonly minN: number;
  readonly limit: number | null;
  readonly status: LatencyCheckStatus;
}

export interface LatencyGateResult {
  readonly passed: boolean;
  readonly checks: readonly LatencyCheckResult[];
  readonly problems: readonly string[];
}

function evaluateCheck(
  check: LatencyCheck,
  baseline: LatencyStats,
  current: LatencyStats,
): LatencyCheckResult {
  const baselineValue = baseline.slices[check.slice][check.stage][check.stat];
  const currentStats = current.slices[check.slice][check.stage];
  const currentValue = currentStats[check.stat];
  const common = {
    slice: check.slice,
    stage: check.stage,
    stat: check.stat,
    baselineValue,
    currentValue,
    currentN: currentStats.n,
    minN: check.minN,
  };

  if (baselineValue === null) {
    return { ...common, limit: null, status: "no_baseline" };
  }
  const limit = limitMs(check, baselineValue);
  if (currentStats.n === 0 || currentValue === null) {
    return { ...common, limit, status: "missing" };
  }
  if (currentStats.n < check.minN) {
    return { ...common, limit, status: "low_n" };
  }
  if (currentValue > limit) {
    return { ...common, limit, status: "regression" };
  }
  if (currentValue < baselineValue - toleranceMs(check, baselineValue)) {
    return { ...common, limit, status: "improved" };
  }
  return { ...common, limit, status: "pass" };
}

function checkRan(status: LatencyCheckStatus): boolean {
  return status === "pass" || status === "improved" || status === "regression";
}

/**
 * Compares the current stats with the baseline. The gate fails on a
 * `regression` or `missing` check, on a run problem, on a FAILED run in the
 * current stats (`source.failedRuns`, also for a stats file with no run
 * problems), on a fixture that is not the fixture of the baseline, and when
 * no check ran.
 */
export function compareLatency(
  baseline: LatencyBaseline,
  current: LatencyStats,
  runProblems: readonly string[] = [],
): LatencyGateResult {
  const checks = baseline.checks.map((check) =>
    evaluateCheck(check, baseline, current),
  );
  const problems = [...runProblems];
  if (current.source.failedRuns > 0) {
    problems.push(
      `The current stats include ${current.source.failedRuns} FAILED run(s) (source.failedRuns = ${current.source.failedRuns}).`,
    );
  }
  if (current.source.fixtureId !== baseline.source.fixtureId) {
    problems.push(
      `The fixture of the current runs (${current.source.fixtureId}) is not the fixture of the baseline (${baseline.source.fixtureId}).`,
    );
  }
  if (!checks.some((check) => checkRan(check.status))) {
    problems.push(
      "No check ran. Each check is low_n, no_baseline or missing.",
    );
  }
  const failedCheck = checks.some(
    (check) => check.status === "regression" || check.status === "missing",
  );
  return { passed: problems.length === 0 && !failedCheck, checks, problems };
}

function fmtValue(value: number | null): string {
  return value === null ? "-" : value.toFixed(1);
}

function fmtMs(value: number | null): string {
  return value === null ? "-" : `${value.toFixed(1)} ms`;
}

function describeSource(source: LatencySource): string {
  const prompts =
    source.promptVersions.length > 0 ? source.promptVersions.join(",") : "none";
  return `${source.runIds.length} runs, ${source.totalTurns} turns, prompts ${prompts}, fixture ${source.fixtureId}`;
}

function renderTable(rows: readonly (readonly string[])[]): string[] {
  const widths = rows[0]?.map((_, column) =>
    Math.max(...rows.map((row) => row[column]?.length ?? 0)),
  ) ?? [];
  return rows.map((row) =>
    row
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join("  ")
      .trimEnd(),
  );
}

/** The plain-text output of the gate. */
export function renderLatencyGateText(
  result: LatencyGateResult,
  baseline: LatencyStats,
  current: LatencyStats,
): string {
  const count = (status: LatencyCheckStatus): number =>
    result.checks.filter((check) => check.status === status).length;
  const skipped = count("low_n") + count("no_baseline");
  const improved = count("improved");

  const lines = [
    `Latency gate: ${result.passed ? "PASS" : "FAIL"} (${result.checks.length} checks: ${count("pass")} pass, ${improved} improved, ${count("regression")} regression, ${count("missing")} missing, ${skipped} skipped)`,
    `Baseline: ${describeSource(baseline.source)}`,
    `Current:  ${describeSource(current.source)}`,
    ...renderTable([
      ["SLICE", "STAGE", "STAT", "BASE", "NOW", "LIMIT", "N", "STATUS"],
      ...result.checks.map((check) => [
        check.slice,
        check.stage,
        check.stat,
        fmtValue(check.baselineValue),
        fmtValue(check.currentValue),
        fmtValue(check.limit),
        String(check.currentN),
        check.status,
      ]),
    ]),
    `Info: groq_queue_time_ms median ${fmtMs(baseline.slices.all.groq_queue_time_ms.median)} (baseline), ${fmtMs(current.slices.all.groq_queue_time_ms.median)} (current)`,
  ];
  if (skipped > 0) {
    lines.push(
      "Note: low_n means fewer current values than minN of the check. no_baseline means the baseline has no value. These checks did not run.",
    );
  }
  for (const problem of result.problems) {
    lines.push(`Problem: ${problem}`);
  }
  if (improved > 0) {
    lines.push(
      `Hint: ${improved} check(s) improved. If the change is real, examine a baseline update: pnpm bench:gate --write-baseline`,
    );
  }
  return lines.join("\n");
}

/** Two-space JSON with a final newline. */
export function serializeLatencyJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
