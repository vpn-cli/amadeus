/**
 * The pass rule for "N calls work". The rule was set before the first measurement.
 * Do not change a value of PASS_RULE after a measurement: the results must not change the rule.
 * Pure: no I/O, no timer, no clock, no random value.
 */
import { round1, summarize } from "./stats.js";
import type { CallWindowData, ServerWindowData, StepStats } from "./types.js";

export interface PassRule {
  readonly version: 1;
  /** A call must get `session_ready` in this time after its socket opens. */
  readonly readyTimeoutMs: number;
  /** The server must send a probe message at least each time this period ends. */
  readonly probeSilenceMaxMs: number;
  /** No event-loop lag sample may be more than this value. */
  readonly lagSampleMaxMs: number;
  /** No send buffer of a call socket may be more than this value. */
  readonly sendBufferMaxBytes: number;
  /** Each call must complete this number of turns or more. */
  readonly minTurnsPerCall: number;
  readonly responseP95MaxMs: number;
  readonly lagP99MaxMs: number;
  readonly sendLatenessP99MaxMs: number;
}

/**
 * 900 ms: the nominal response time with the fake adapters (696 ms) plus 204 ms.
 * 50 ms: 2.5 mic frame periods. 10 ms: half of a mic frame period (the load generator kept real time).
 * 1000 ms of event-loop lag is an audio gap of 1 s. 262144 bytes are 8.2 s of mic audio.
 */
export const PASS_RULE: PassRule = Object.freeze({
  version: 1,
  readyTimeoutMs: 5000,
  probeSilenceMaxMs: 5000,
  lagSampleMaxMs: 1000,
  sendBufferMaxBytes: 262144,
  minTurnsPerCall: 1,
  responseP95MaxMs: 900,
  lagP99MaxMs: 50,
  sendLatenessP99MaxMs: 10,
});

/** 576 (VAD end silence) + 80 (fake STT) + 20 (fake LLM) + 20 (fake TTS). */
export const NOMINAL_RESPONSE_MS = 696;

export type RuleFailureCode =
  | "calls_not_ready"
  | "server_exited"
  | "window_aborted"
  | "calls_closed"
  | "error_events"
  | "audio_defects"
  | "calls_without_turn"
  | "turns_not_ok"
  | "response_p95"
  | "lag_p99"
  | "generator_late";

export const RULE_FAILURE_CODES: readonly RuleFailureCode[] = Object.freeze([
  "calls_not_ready",
  "server_exited",
  "window_aborted",
  "calls_closed",
  "error_events",
  "audio_defects",
  "calls_without_turn",
  "turns_not_ok",
  "response_p95",
  "lag_p99",
  "generator_late",
] as const);

export interface RuleFailure {
  readonly code: RuleFailureCode;
  readonly message: string;
}

export interface StepVerdict {
  readonly passed: boolean;
  readonly failures: readonly RuleFailure[];
}

function overLimit(value: number | null, limit: number): boolean {
  return value === null || value > limit;
}

function msText(value: number | null): string {
  return value === null ? "no sample" : `${value} ms`;
}

/** The failure message of each code, or null if the condition of the code is false. */
function failureMessages(stats: StepStats, rule: PassRule): Record<RuleFailureCode, string | null> {
  return {
    calls_not_ready:
      stats.callsReady < stats.calls ? `${stats.callsReady} of ${stats.calls} calls got session_ready in ${rule.readyTimeoutMs} ms` : null,
    server_exited: stats.serverExited ? "the server process stopped before the end of the window" : null,
    window_aborted: stats.windowAborted ? "the window stopped early: a probe or a send buffer was over its limit" : null,
    calls_closed:
      stats.callsOpenAtEnd < stats.calls ? `${stats.callsOpenAtEnd} of ${stats.calls} calls had an open socket at the end of the window` : null,
    error_events: stats.errorEvents > 0 ? `${stats.errorEvents} error events` : null,
    audio_defects: stats.audioDefects > 0 ? `${stats.audioDefects} agent audio defects` : null,
    calls_without_turn:
      stats.callsWithTurn < stats.calls
        ? `${stats.callsWithTurn} of ${stats.calls} calls completed ${rule.minTurnsPerCall} or more turns`
        : null,
    turns_not_ok: stats.turnsOk < stats.turns ? `${stats.turnsOk} of ${stats.turns} turns had the outcome ok` : null,
    response_p95: overLimit(stats.responseMs.p95, rule.responseP95MaxMs)
      ? `response time p95 ${msText(stats.responseMs.p95)} (limit ${rule.responseP95MaxMs} ms)`
      : null,
    lag_p99: overLimit(stats.lagMs.p99, rule.lagP99MaxMs)
      ? `event-loop lag p99 ${msText(stats.lagMs.p99)} (limit ${rule.lagP99MaxMs} ms)`
      : null,
    generator_late: overLimit(stats.sendLatenessMs.p99, rule.sendLatenessP99MaxMs)
      ? `mic frame lateness p99 ${msText(stats.sendLatenessMs.p99)} (limit ${rule.sendLatenessP99MaxMs} ms)`
      : null,
  };
}

/** Applies the pass rule to one step. A value equal to its limit passes. */
export function evaluateStep(stats: StepStats, rule: PassRule = PASS_RULE): StepVerdict {
  const messages = failureMessages(stats, rule);
  const failures: RuleFailure[] = [];
  for (const code of RULE_FAILURE_CODES) {
    const message = messages[code];
    if (message !== null) failures.push({ code, message });
  }
  return { passed: failures.length === 0, failures };
}

/** One sentence for each condition of the rule, in the sequence of RULE_FAILURE_CODES. */
export function describeRule(rule: PassRule = PASS_RULE): readonly string[] {
  return [
    `Each of the N calls gets \`session_ready\` in ${rule.readyTimeoutMs} ms or less after its socket opens.`,
    "The server process runs until the end of the window.",
    `The server sends a probe message at least each ${rule.probeSilenceMaxMs} ms, and no lag sample is more than ${rule.lagSampleMaxMs} ms.`,
    `Each of the N calls has an open socket at the end of the window, and no send buffer is more than ${rule.sendBufferMaxBytes} bytes.`,
    "No call gets an `error` event, and no socket has an error.",
    "The agent audio has no defect: each frame decodes, the `seq` values have no gap, and `total_bytes` is equal to the received bytes.",
    `Each call completes ${rule.minTurnsPerCall} or more turns.`,
    "Each turn has the outcome `ok`.",
    `The p95 of the response time is ${rule.responseP95MaxMs} ms or less.`,
    `The p99 of the event-loop lag is ${rule.lagP99MaxMs} ms or less.`,
    `The p99 of the mic frame lateness is ${rule.sendLatenessP99MaxMs} ms or less.`,
  ];
}

const BYTES_PER_MIB = 1048576;

function maxMiB(bytes: readonly number[]): number | null {
  if (bytes.length === 0) return null;
  let max = -Infinity;
  for (const value of bytes) if (value > max) max = value;
  return round1(max / BYTES_PER_MIB);
}

function sum(calls: readonly CallWindowData[], pick: (call: CallWindowData) => number): number {
  let total = 0;
  for (const call of calls) total += pick(call);
  return total;
}

function joined(calls: readonly CallWindowData[], pick: (call: CallWindowData) => readonly number[]): number[] {
  const all: number[] = [];
  for (const call of calls) {
    for (const value of pick(call)) all.push(value);
  }
  return all;
}

/** Joins the data of all calls and of the server into the StepStats of one step. */
export function buildStepStats(input: {
  readonly calls: readonly CallWindowData[];
  readonly server: ServerWindowData;
  readonly windowMs: number;
  readonly rule?: PassRule;
}): StepStats {
  const rule = input.rule ?? PASS_RULE;
  const { calls, server } = input;
  return {
    calls: calls.length,
    callsReady: calls.filter((call) => call.ready).length,
    callsOpenAtEnd: calls.filter((call) => call.openAtEnd).length,
    callsWithTurn: calls.filter((call) => call.turns >= rule.minTurnsPerCall).length,
    errorEvents: sum(calls, (call) => call.errorEvents),
    audioDefects: sum(calls, (call) => call.audioDefects),
    serverExited: server.exited,
    windowAborted: server.aborted,
    turns: sum(calls, (call) => call.turns),
    turnsOk: sum(calls, (call) => call.turnsOk),
    responseMs: summarize(joined(calls, (call) => call.responseMs)),
    totalMs: summarize(joined(calls, (call) => call.totalMs)),
    vadEndMs: summarize(joined(calls, (call) => call.vadEndMs)),
    sendLatenessMs: summarize(joined(calls, (call) => call.sendLatenessMs)),
    lagMs: summarize(server.lagMs),
    rssMaxMiB: maxMiB(server.rssBytes),
    heapUsedMaxMiB: maxMiB(server.heapUsedBytes),
    memorySamples: server.rssBytes.length,
    cpuPercent: server.cpuPercent,
    eventLoopUtilization: server.eventLoopUtilization,
    windowMs: Math.round(input.windowMs),
  };
}
