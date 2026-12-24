/**
 * The step plan of the load test: which number of concurrent calls the next step uses.
 * The plan multiplies the number of calls by a factor until a step fails, then it does a binary search.
 * Pure: no I/O, no timer, no clock, no random value.
 */

export interface StepPlanConfig {
  /** The number of calls of the first step. */
  readonly start: number;
  /** The multiplier between steps until the first failed step. */
  readonly factor: number;
  /** The largest number of calls of a step. */
  readonly max: number;
  /** The search stops when the failed bound minus the passed bound is this value or less. */
  readonly resolution: number;
}

export const DEFAULT_STEP_PLAN: StepPlanConfig = Object.freeze({ start: 8, factor: 2, max: 512, resolution: 1 });

export interface StepRecord {
  readonly calls: number;
  readonly passed: boolean;
}

export type StopReason = "resolved" | "max_reached" | "time_limit";

/** The time of one step that is not in its measurement window: the start of the calls and their close. */
export const STEP_OVERHEAD_MS = 20000;
/** The default time limit of one measurement run. Also the maximum of --time-limit-ms. */
export const DEFAULT_TIME_LIMIT_MS = 840000;
/** A measurement run never takes more than 15 minutes. */
export const HARD_TIME_LIMIT_MS = 900000;

/** Gives null if the config is correct. If not, gives a text that tells the problem. */
export function validateStepPlan(config: StepPlanConfig): string | null {
  const names = ["start", "factor", "max", "resolution"] as const;
  for (const name of names) {
    if (!Number.isInteger(config[name])) return `${name} must be an integer, got ${config[name]}`;
  }
  if (config.start < 1) return `start must be 1 or more, got ${config.start}`;
  if (config.factor < 2) return `factor must be 2 or more, got ${config.factor}`;
  if (config.max < config.start) return `max (${config.max}) must be equal to or more than start (${config.start})`;
  if (config.resolution < 1) return `resolution must be 1 or more, got ${config.resolution}`;
  return null;
}

/**
 * hi: the smallest number of calls of a failed step, or null.
 * lo: the largest number of calls of a passed step below hi, or 0.
 */
export function searchBounds(history: readonly StepRecord[]): { readonly lo: number; readonly hi: number | null } {
  let hi: number | null = null;
  for (const step of history) {
    if (!step.passed && (hi === null || step.calls < hi)) hi = step.calls;
  }
  let lo = 0;
  for (const step of history) {
    if (step.passed && (hi === null || step.calls < hi) && step.calls > lo) lo = step.calls;
  }
  return { lo, hi };
}

/** The number of calls of the next step, or null if the plan is complete. */
export function nextCallCount(config: StepPlanConfig, history: readonly StepRecord[]): number | null {
  const { lo, hi } = searchBounds(history);
  if (hi === null) {
    if (lo === 0) return config.start;
    if (lo >= config.max) return null;
    return Math.min(config.max, lo * config.factor);
  }
  if (hi - lo <= config.resolution) return null;
  return lo + Math.floor((hi - lo) / 2);
}

/** null while the plan has a next step. If not: "max_reached" if no step failed, "resolved" if a step failed. */
export function stopReasonOf(config: StepPlanConfig, history: readonly StepRecord[]): "resolved" | "max_reached" | null {
  if (nextCallCount(config, history) !== null) return null;
  return searchBounds(history).hi === null ? "max_reached" : "resolved";
}

/** True if a step with this window, plus STEP_OVERHEAD_MS, ends at the time limit or before it. */
export function stepFitsTimeLimit(elapsedMs: number, windowMs: number, timeLimitMs: number): boolean {
  return elapsedMs + windowMs + STEP_OVERHEAD_MS <= timeLimitMs;
}
