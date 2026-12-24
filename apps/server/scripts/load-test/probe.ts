/**
 * The probe of the server process. It runs in the server child process (server-entry.ts) and sends its numbers
 * to the load-test script through the IPC channel of the child process. The server gets no new HTTP route.
 * Times are in milliseconds, memory in bytes and CPU time in microseconds.
 */
import { performance } from "node:perf_hooks";
import { round1 } from "./stats.js";
import type { ServerWindowData } from "./types.js";

/** The planned interval of the lag timer. */
export const PROBE_LAG_INTERVAL_MS = 20;
/** The interval of the report timer: one ProbeMessage each interval. */
export const PROBE_REPORT_INTERVAL_MS = 1000;

/** One report of the probe. lagMs holds the lag samples since the last report. */
export interface ProbeMessage {
  readonly type: "load_test_probe";
  readonly monoMs: number;
  readonly lagMs: readonly number[];
  readonly rssBytes: number;
  readonly heapUsedBytes: number;
  readonly cpuMicros: number;
  readonly eluActiveMs: number;
  readonly eluIdleMs: number;
}

const NUMBER_FIELDS = ["monoMs", "rssBytes", "heapUsedBytes", "cpuMicros", "eluActiveMs", "eluIdleMs"] as const;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** True if the value is a ProbeMessage with finite numbers. */
export function isProbeMessage(value: unknown): value is ProbeMessage {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record.type !== "load_test_probe") return false;
  for (const field of NUMBER_FIELDS) {
    if (!isFiniteNumber(record[field])) return false;
  }
  const lag = record.lagMs;
  return Array.isArray(lag) && lag.every(isFiniteNumber);
}

/** The lateness of a timer call. An early call gives 0. */
export function timerLagMs(plannedAtMs: number, actualAtMs: number): number {
  return Math.max(0, actualAtMs - plannedAtMs);
}

/** The clock, the timers and the process values of the probe. The tests give fakes. */
export interface ProbeDeps {
  readonly now: () => number;
  /** Starts a one-shot timer. The result cancels it. */
  readonly setTimer: (callback: () => void, delayMs: number) => () => void;
  readonly memory: () => { readonly rss: number; readonly heapUsed: number };
  /** The CPU time of the process (user + system), in microseconds. */
  readonly cpuMicros: () => number;
  /** The event-loop active and idle time since the process start, in milliseconds. */
  readonly elu: () => { readonly active: number; readonly idle: number };
}

function defaultDeps(): ProbeDeps {
  return {
    now: () => performance.now(),
    setTimer: (callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref();
      return () => clearTimeout(timer);
    },
    memory: () => {
      const usage = process.memoryUsage();
      return { rss: usage.rss, heapUsed: usage.heapUsed };
    },
    cpuMicros: () => {
      const usage = process.cpuUsage();
      return usage.user + usage.system;
    },
    elu: () => {
      const elu = performance.eventLoopUtilization();
      return { active: elu.active, idle: elu.idle };
    },
  };
}

/**
 * Starts the lag timer (each 20 ms) and the report timer (each 1000 ms).
 * The result is a stop function that cancels both timers.
 */
export function startProbe(send: (message: ProbeMessage) => void, deps: ProbeDeps = defaultDeps()): () => void {
  let samples: number[] = [];
  let stopped = false;
  let plannedAtMs = deps.now() + PROBE_LAG_INTERVAL_MS;
  let cancelLag: () => void = () => {};
  let cancelReport: () => void = () => {};

  const lagTick = (): void => {
    if (stopped) return;
    const nowMs = deps.now();
    samples.push(timerLagMs(plannedAtMs, nowMs));
    plannedAtMs = nowMs + PROBE_LAG_INTERVAL_MS;
    cancelLag = deps.setTimer(lagTick, PROBE_LAG_INTERVAL_MS);
  };

  const reportTick = (): void => {
    if (stopped) return;
    const memory = deps.memory();
    const elu = deps.elu();
    const message: ProbeMessage = {
      type: "load_test_probe",
      monoMs: deps.now(),
      lagMs: samples,
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      cpuMicros: deps.cpuMicros(),
      eluActiveMs: elu.active,
      eluIdleMs: elu.idle,
    };
    samples = [];
    cancelReport = deps.setTimer(reportTick, PROBE_REPORT_INTERVAL_MS);
    send(message);
  };

  cancelLag = deps.setTimer(lagTick, PROBE_LAG_INTERVAL_MS);
  cancelReport = deps.setTimer(reportTick, PROBE_REPORT_INTERVAL_MS);

  return () => {
    stopped = true;
    cancelLag();
    cancelReport();
  };
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * The server data of one measurement window, from the probe messages of the window.
 * The lag samples of the first message are from before the window, so they are not used.
 * cpuPercent is the CPU time of the process as a percent of one core; eventLoopUtilization is in [0, 1].
 */
export function summarizeProbeWindow(
  messages: readonly ProbeMessage[],
  flags: { readonly exited: boolean; readonly aborted: boolean },
): ServerWindowData {
  const lagMs = messages.slice(1).flatMap((message) => message.lagMs);
  const rssBytes = messages.map((message) => message.rssBytes);
  const heapUsedBytes = messages.map((message) => message.heapUsedBytes);
  const first = messages[0];
  const last = messages.at(-1);
  let cpuPercent: number | null = null;
  let eventLoopUtilization: number | null = null;
  if (messages.length >= 2 && first !== undefined && last !== undefined) {
    const wallMs = last.monoMs - first.monoMs;
    if (wallMs > 0) cpuPercent = round1((100 * ((last.cpuMicros - first.cpuMicros) / 1000)) / wallMs);
    const activeMs = last.eluActiveMs - first.eluActiveMs;
    const idleMs = last.eluIdleMs - first.eluIdleMs;
    if (activeMs + idleMs > 0) eventLoopUtilization = round3(activeMs / (activeMs + idleMs));
  }
  return {
    exited: flags.exited,
    aborted: flags.aborted,
    lagMs,
    rssBytes,
    heapUsedBytes,
    cpuPercent,
    eventLoopUtilization,
  };
}
