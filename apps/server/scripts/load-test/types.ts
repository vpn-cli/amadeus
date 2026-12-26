/**
 * Shared types of the load test. Types only: no code.
 * All time values are in milliseconds and all memory values in bytes, unless the name says MiB.
 */

/** The statistics of one list of samples. Each statistic is null if the list is empty. */
export interface Summary {
  readonly n: number;
  readonly p50: number | null;
  readonly p95: number | null;
  readonly p99: number | null;
  readonly max: number | null;
}

/** The data of one simulated call in the measurement window of a step. */
export interface CallWindowData {
  readonly ready: boolean;
  readonly openAtEnd: boolean;
  readonly errorEvents: number;
  readonly audioDefects: number;
  readonly turns: number;
  readonly turnsOk: number;
  readonly responseMs: readonly number[];
  readonly totalMs: readonly number[];
  readonly vadEndMs: readonly number[];
  readonly sendLatenessMs: readonly number[];
}

/** The data of the server process in the measurement window of a step. */
export interface ServerWindowData {
  readonly exited: boolean;
  readonly aborted: boolean;
  readonly lagMs: readonly number[];
  readonly rssBytes: readonly number[];
  readonly heapUsedBytes: readonly number[];
  readonly cpuPercent: number | null;
  readonly eventLoopUtilization: number | null;
}

/** The joined data of one step: all calls and the server. The pass rule reads this object. */
export interface StepStats {
  readonly calls: number;
  readonly callsReady: number;
  readonly callsOpenAtEnd: number;
  readonly callsWithTurn: number;
  readonly errorEvents: number;
  readonly audioDefects: number;
  readonly serverExited: boolean;
  readonly windowAborted: boolean;
  readonly turns: number;
  readonly turnsOk: number;
  readonly responseMs: Summary;
  readonly totalMs: Summary;
  readonly vadEndMs: Summary;
  readonly sendLatenessMs: Summary;
  readonly lagMs: Summary;
  readonly rssMaxMiB: number | null;
  readonly heapUsedMaxMiB: number | null;
  readonly memorySamples: number;
  readonly cpuPercent: number | null;
  readonly eventLoopUtilization: number | null;
  readonly windowMs: number;
}

/** The machine that did the measurement. */
export interface MachineInfo {
  readonly cpuModel: string;
  readonly logicalCores: number;
  readonly os: string;
  readonly nodeVersion: string;
  readonly totalMemoryMiB: number;
  readonly cpuLoadBeforePercent: number | null;
}

export type AffinityMethod = "windows-processor-affinity" | "linux-taskset" | "none";

/**
 * How the server process was limited to one core or to a list of logical processors, or why it was not.
 * requested "one-core" means that a core limit was requested. cpuIndex is the lowest index of the limit.
 */
export interface AffinityResult {
  readonly requested: "one-core" | "none";
  readonly limited: boolean;
  readonly method: AffinityMethod;
  readonly cpuIndex: number | null;
  /** The sorted list of the logical processors of a limit to 2 or more processors. Absent in the run files of part 1. */
  readonly cpuIndexes?: readonly number[] | undefined;
  readonly detail: string;
}
