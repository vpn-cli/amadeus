/**
 * The run file of one measurement run: its form (a Zod schema), its JSON text, its default name and its result.
 * Pure: no I/O, no timer, no clock, no random value.
 * The run file holds no host name, no user name and no environment value other than the fixed server variables.
 */
import { z } from "zod";
import { type StepPlanConfig, type StopReason, searchBounds, stopReasonOf } from "./plan.js";
import { type PassRule, RULE_FAILURE_CODES, type RuleFailure, type RuleFailureCode } from "./rule.js";
import type { AffinityResult, MachineInfo, StepStats } from "./types.js";

/** A run file or a set of run files that the load test cannot use. details has one text for each problem. */
export class LoadTestInputError extends Error {
  readonly details: readonly string[];

  constructor(message: string, details: readonly string[] = []) {
    super(details.length > 0 ? `${message}\n${details.map((detail) => `  - ${detail}`).join("\n")}` : message);
    this.name = "LoadTestInputError";
    this.details = details;
  }
}

export interface LoadTestStep {
  readonly calls: number;
  readonly serverPid: number;
  readonly passed: boolean;
  readonly failures: readonly RuleFailure[];
  readonly stats: StepStats;
}

export interface LoadTestRun {
  readonly version: 1;
  /** The file name without '.json'. */
  readonly name: string;
  /** The text of Date.toISOString() (UTC). */
  readonly startedAt: string;
  readonly durationMs: number;
  readonly command: string;
  readonly note: string | null;
  readonly machine: MachineInfo;
  readonly affinity: AffinityResult;
  readonly config: {
    /** A path from the repo root with '/' separators. */
    readonly fixture: string;
    readonly fixtureMs: number;
    readonly windowMs: number;
    readonly rampMs: number;
    readonly settleMs: number;
    readonly timeLimitMs: number;
    readonly plan: StepPlanConfig;
    readonly serverEnv: Readonly<Record<string, string>>;
    /** The value of VAD_WORKERS in the server process of each step. Absent in the run files of part 1 (0 workers). */
    readonly vadWorkers?: number | undefined;
  };
  readonly rule: PassRule;
  readonly steps: readonly LoadTestStep[];
  readonly result: {
    readonly maxPassingCalls: number;
    readonly firstFailingCalls: number | null;
    readonly stopReason: StopReason;
    readonly generatorLimited: boolean;
  };
}

/** A run name: lower-case letters, digits and '-', 1 to 64 characters, no '-' at the start. */
export const RUN_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const count = z.number().int().nonnegative();
const nonNegative = z.number().nonnegative();
const numberOrNull = z.number().nullable();

const SummarySchema = z.strictObject({
  n: count,
  p50: numberOrNull,
  p95: numberOrNull,
  p99: numberOrNull,
  max: numberOrNull,
});

const StepStatsSchema = z.strictObject({
  calls: count,
  callsReady: count,
  callsOpenAtEnd: count,
  callsWithTurn: count,
  errorEvents: count,
  audioDefects: count,
  serverExited: z.boolean(),
  windowAborted: z.boolean(),
  turns: count,
  turnsOk: count,
  responseMs: SummarySchema,
  totalMs: SummarySchema,
  vadEndMs: SummarySchema,
  sendLatenessMs: SummarySchema,
  lagMs: SummarySchema,
  rssMaxMiB: numberOrNull,
  heapUsedMaxMiB: numberOrNull,
  memorySamples: count,
  cpuPercent: numberOrNull,
  eventLoopUtilization: numberOrNull,
  windowMs: nonNegative,
});

const FAILURE_CODES = RULE_FAILURE_CODES as unknown as readonly [RuleFailureCode, ...RuleFailureCode[]];

const RuleFailureSchema = z.strictObject({
  code: z.enum(FAILURE_CODES),
  message: z.string(),
});

const StepSchema = z.strictObject({
  calls: z.number().int().positive(),
  serverPid: z.number().int().positive(),
  passed: z.boolean(),
  failures: z.array(RuleFailureSchema),
  stats: StepStatsSchema,
});

const MachineSchema = z.strictObject({
  cpuModel: z.string().min(1),
  logicalCores: z.number().int().positive(),
  os: z.string().min(1),
  nodeVersion: z.string().min(1),
  totalMemoryMiB: z.number().int().positive(),
  cpuLoadBeforePercent: numberOrNull,
});

const AffinitySchema = z.strictObject({
  requested: z.enum(["one-core", "none"]),
  limited: z.boolean(),
  method: z.enum(["windows-processor-affinity", "linux-taskset", "none"]),
  cpuIndex: z.number().int().nonnegative().nullable(),
  cpuIndexes: z.array(z.number().int().nonnegative()).min(1).optional(),
  detail: z.string(),
});

const StepPlanSchema = z.strictObject({
  start: z.number().int().positive(),
  factor: z.number().int().positive(),
  max: z.number().int().positive(),
  resolution: z.number().int().positive(),
});

const PassRuleSchema = z.strictObject({
  version: z.literal(1),
  readyTimeoutMs: nonNegative,
  probeSilenceMaxMs: nonNegative,
  lagSampleMaxMs: nonNegative,
  sendBufferMaxBytes: nonNegative,
  minTurnsPerCall: count,
  responseP95MaxMs: nonNegative,
  lagP99MaxMs: nonNegative,
  sendLatenessP99MaxMs: nonNegative,
});

/** The Zod schema of a run file. Each object is strict: a key that the interface does not have is an error. */
export const LoadTestRunSchema = z.strictObject({
  version: z.literal(1),
  name: z.string().regex(RUN_NAME_PATTERN),
  startedAt: z.string().regex(ISO_UTC_PATTERN),
  durationMs: nonNegative,
  command: z.string().min(1),
  note: z.string().nullable(),
  machine: MachineSchema,
  affinity: AffinitySchema,
  config: z.strictObject({
    fixture: z.string().min(1),
    fixtureMs: nonNegative,
    windowMs: nonNegative,
    rampMs: nonNegative,
    settleMs: nonNegative,
    timeLimitMs: nonNegative,
    plan: StepPlanSchema,
    serverEnv: z.record(z.string(), z.string()),
    vadWorkers: count.optional(),
  }),
  rule: PassRuleSchema,
  steps: z.array(StepSchema),
  result: z.strictObject({
    maxPassingCalls: count,
    firstFailingCalls: z.number().int().positive().nullable(),
    stopReason: z.enum(["resolved", "max_reached", "time_limit"]),
    generatorLimited: z.boolean(),
  }),
});

function issuePath(path: readonly PropertyKey[]): string {
  if (path.length === 0) return "(root)";
  let text = "";
  for (const part of path) {
    if (typeof part === "number") text += `[${part}]`;
    else text += text === "" ? String(part) : `.${String(part)}`;
  }
  return text;
}

/**
 * Parses the JSON value of a run file.
 * @throws LoadTestInputError with one detail for each Zod issue, with its path (for example "steps[0].stats").
 */
export function parseLoadTestRun(raw: unknown, source?: string): LoadTestRun {
  const parsed = LoadTestRunSchema.safeParse(raw);
  if (!parsed.success) {
    throw new LoadTestInputError(
      `${source ?? "run file"}: not a valid load test run file.`,
      parsed.error.issues.map((issue) => `${issuePath(issue.path)}: ${issue.message}`),
    );
  }
  return parsed.data;
}

/** The text of a run file: JSON with 2 spaces and one last line feed. */
export function serializeLoadTestRun(run: LoadTestRun): string {
  return `${JSON.stringify(run, null, 2)}\n`;
}

/** The number of VAD workers of a run: config.vadWorkers, or 0 for a run file of part 1. */
export function vadWorkersOf(run: LoadTestRun): number {
  return run.config.vadWorkers ?? 0;
}

/**
 * The sorted list of the logical processors of the core limit of a run.
 * Null if the run had no core limit, or if the run file gives no processor.
 */
export function limitedProcessorsOf(run: LoadTestRun): readonly number[] | null {
  if (!run.affinity.limited) return null;
  if (run.affinity.cpuIndexes !== undefined) return [...run.affinity.cpuIndexes].sort((a, b) => a - b);
  return run.affinity.cpuIndex === null ? null : [run.affinity.cpuIndex];
}

const pad2 = (value: number): string => String(value).padStart(2, "0");

/** "load-test-YYYYMMDD-HHMMSS" in UTC. */
export function defaultRunName(startedAt: Date): string {
  const date = `${startedAt.getUTCFullYear()}${pad2(startedAt.getUTCMonth() + 1)}${pad2(startedAt.getUTCDate())}`;
  const time = `${pad2(startedAt.getUTCHours())}${pad2(startedAt.getUTCMinutes())}${pad2(startedAt.getUTCSeconds())}`;
  return `load-test-${date}-${time}`;
}

/**
 * The result of a run from its steps.
 * generatorLimited: the smallest failed step failed only by the rule generator_late (the load generator was late).
 */
export function buildRunResult(plan: StepPlanConfig, steps: readonly LoadTestStep[]): LoadTestRun["result"] {
  const { lo, hi } = searchBounds(steps);
  let generatorLimited = false;
  if (hi !== null) {
    const failing = steps.find((step) => step.calls === hi);
    generatorLimited =
      failing !== undefined && failing.failures.length >= 1 && failing.failures.every((failure) => failure.code === "generator_late");
  }
  return {
    maxPassingCalls: lo,
    firstFailingCalls: hi,
    stopReason: stopReasonOf(plan, steps) ?? "time_limit",
    generatorLimited,
  };
}
