/**
 * The text of docs/capacity-report.md, made from the run files of the load test.
 * Pure: no I/O, no timer, no clock, no random value. The same runs give the same text.
 * The text is new text for docs/, so it obeys ASD-STE100 (.agents/rules/ste.md).
 */
import { isDeepStrictEqual } from "node:util";
import { NOMINAL_RESPONSE_MS, PASS_RULE, type PassRule, describeRule } from "./rule.js";
import { LoadTestInputError, type LoadTestRun, limitedProcessorsOf, vadWorkersOf } from "./run-file.js";
import { round1 } from "./stats.js";
import type { AffinityResult } from "./types.js";

export const REPORT_HEADINGS: readonly string[] = Object.freeze([
  "# Capacity report",
  "## 1. Measures",
  "## 2. Pass rule",
  "## 3. Method",
  "## 4. Result",
  "## 5. Runs",
  "## 6. Limits",
]);

export type Headline =
  | { readonly kind: "one_core"; readonly calls: number; readonly runs: number }
  | { readonly kind: "no_one_core_claim" }
  | { readonly kind: "no_measurement" };

/** The number of logical processors of the core limit of a run, or null for a run with no core limit. */
function processorCountOf(run: LoadTestRun): number | null {
  return limitedProcessorsOf(run)?.length ?? null;
}

/**
 * No run: no_measurement. If not, only the runs with 0 VAD workers count.
 * One or more such runs, each with a limit of exactly one logical processor: one_core with the minimum result
 * and the number of these runs.
 * If not: no_one_core_claim.
 */
export function headlineOf(runs: readonly LoadTestRun[]): Headline {
  if (runs.length === 0) return { kind: "no_measurement" };
  const mainThread = runs.filter((run) => vadWorkersOf(run) === 0);
  if (mainThread.length === 0 || !mainThread.every((run) => processorCountOf(run) === 1)) return { kind: "no_one_core_claim" };
  return { kind: "one_core", calls: Math.min(...mainThread.map((run) => run.result.maxPassingCalls)), runs: mainThread.length };
}

export function resultLine(headline: Headline): string {
  switch (headline.kind) {
    case "one_core":
      return `Result: ${headline.calls} concurrent calls on one core ${nText(headline.runs)}.`;
    case "no_one_core_claim":
      return "Result: no result for one core.";
    case "no_measurement":
      return "Result: no measurement.";
  }
}

/** "(n = 1 run)" or "(n = <k> runs)". */
function nText(runs: number): string {
  return `(n = ${runs} ${runs === 1 ? "run" : "runs"})`;
}

/** "1 call" or "<k> calls". */
function callsText(calls: number): string {
  return `${calls} ${calls === 1 ? "call" : "calls"}`;
}

const HEADER_MEASURES = "| Measure | Unit | Definition |";
const HEADER_RESULT = "| Run | Date (UTC) | Core limit | Largest N that passes | Smallest N that fails | Stop reason |";
const HEADER_FACTS = "| Item | Value |";
export const HEADER_CONFIG = "| VAD workers | Logical processors | Runs (n) | Run numbers | Result (calls) | Result of each run (calls) |";
const HEADER_A =
  "| Calls | Verdict | Failed rules | Turns (n) | Response time p50 (ms) | Response time p95 (ms) | Mic frame lateness p99 (ms) | Mic frames (n) |";
const HEADER_B =
  "| Calls | Event-loop lag p50 (ms) | Event-loop lag p99 (ms) | Lag samples (n) | RSS max (MiB) | Heap used max (MiB) | Memory samples (n) | CPU (%) | ELU | `total_ms` p95 (ms) | `vad_end_ms` p95 (ms) |";

/** The separator row of a table with this header line. */
function separatorOf(header: string): string {
  const columns = header.split("|").length - 2;
  return `|${" --- |".repeat(columns)}`;
}

/** One line of text for a table cell: no line break and no column bar. */
function cellText(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

function row(values: readonly string[]): string {
  return `| ${values.map(cellText).join(" | ")} |`;
}

function numberCell(value: number | null): string {
  return value === null ? "n/a" : String(value);
}

function seconds(ms: number): string {
  return `${round1(ms / 1000)} s`;
}

function dateUtc(startedAt: string): string {
  return `${startedAt.slice(0, 10)} ${startedAt.slice(11, 19)}`;
}

/** Sorts by startedAt, then by name. It does not change the input. */
function sortRuns(runs: readonly LoadTestRun[]): LoadTestRun[] {
  return [...runs].sort((a, b) => {
    if (a.startedAt !== b.startedAt) return a.startedAt < b.startedAt ? -1 : 1;
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    return 0;
  });
}

/** The result of one config: a number of VAD workers and a number of logical processors of the core limit. */
export interface ConfigResult {
  readonly vadWorkers: number;
  /** The number of logical processors of the core limit, or null for no core limit. */
  readonly processors: number | null;
  /** The numbers of the runs of the config in the report, in rising sequence. */
  readonly runNumbers: readonly number[];
  /** result.maxPassingCalls of each run, in the sequence of runNumbers. */
  readonly runResults: readonly number[];
  /** The minimum of runResults. */
  readonly calls: number;
}

/** Sorts by processors in rising sequence, with null last. */
function compareProcessors(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

/**
 * The result of each config of these runs. The runs have the numbers of the report (sorted by startedAt, then by name).
 * The configs are sorted by vadWorkers, then by processors, with null last.
 */
export function configResultsOf(runs: readonly LoadTestRun[]): readonly ConfigResult[] {
  const groups: { vadWorkers: number; processors: number | null; runNumbers: number[]; runResults: number[] }[] = [];
  sortRuns(runs).forEach((run, i) => {
    const vadWorkers = vadWorkersOf(run);
    const processors = processorCountOf(run);
    let group = groups.find((entry) => entry.vadWorkers === vadWorkers && entry.processors === processors);
    if (group === undefined) {
      group = { vadWorkers, processors, runNumbers: [], runResults: [] };
      groups.push(group);
    }
    group.runNumbers.push(i + 1);
    group.runResults.push(run.result.maxPassingCalls);
  });
  return groups
    .sort((a, b) => a.vadWorkers - b.vadWorkers || compareProcessors(a.processors, b.processors))
    .map((group) => ({
      vadWorkers: group.vadWorkers,
      processors: group.processors,
      runNumbers: group.runNumbers,
      runResults: group.runResults,
      calls: Math.min(...group.runResults),
    }));
}

const COMPARISON_INTRO =
  "The next sentences compare each config that has VAD workers with the config that has 0 VAD workers and one logical processor.";
const COMPARISON_NO_BASE =
  "This report compares no config, because no run has 0 VAD workers and a limit of one logical processor.";

/** "1 VAD worker and 2 logical processors", or "2 VAD workers and no core limit". */
function configPhrase(config: ConfigResult): string {
  const workers = `${config.vadWorkers} VAD ${config.vadWorkers === 1 ? "worker" : "workers"}`;
  const processors =
    config.processors === null
      ? "no core limit"
      : `${config.processors} ${config.processors === 1 ? "logical processor" : "logical processors"}`;
  return `${workers} and ${processors}`;
}

/** True if the ranges from the minimum to the maximum of the 2 result lists have one or more common values. */
function resultsOverlap(a: readonly number[], b: readonly number[]): boolean {
  return Math.max(Math.min(...a), Math.min(...b)) <= Math.min(Math.max(...a), Math.max(...b));
}

/**
 * The sentences that compare each config with VAD workers (a pool config) with the config
 * of 0 VAD workers and one logical processor (the base config). The input is the output of configResultsOf.
 * No pool config: no sentence. Pool configs and no base config: one sentence that tells this.
 */
export function comparisonSentencesOf(configs: readonly ConfigResult[]): readonly string[] {
  const pools = configs.filter((config) => config.vadWorkers >= 1);
  if (pools.length === 0) return [];
  const base = configs.find((config) => config.vadWorkers === 0 && config.processors === 1);
  if (base === undefined) return [COMPARISON_NO_BASE];
  const b = base.calls;
  const baseText = `the ${callsText(b)} with 0 VAD workers ${nText(base.runResults.length)}`;
  const sentences = [COMPARISON_INTRO];
  for (const pool of pools) {
    const c = pool.calls;
    sentences.push(`The config with ${configPhrase(pool)} has a result of ${callsText(c)} ${nText(pool.runResults.length)}.`);
    if (c > b) sentences.push(`That is ${callsText(c - b)} more than ${baseText}: a gain.`);
    else if (c < b) sentences.push(`That is ${callsText(b - c)} fewer than ${baseText}: a loss.`);
    else sentences.push(`That is equal to ${baseText}: no gain.`);
    if (c !== b) {
      sentences.push(
        resultsOverlap(pool.runResults, base.runResults)
          ? "The results of the runs of the two configs overlap, so the load of the machine can be the cause of the difference."
          : "The results of the runs of the two configs do not overlap.",
      );
    }
  }
  return sentences;
}

/** The rule of all runs. Runs with rules that are not equal cannot go in one report. */
function ruleOf(runs: readonly LoadTestRun[]): PassRule {
  const first = runs[0];
  if (first === undefined) return PASS_RULE;
  const different = runs.filter((run) => !isDeepStrictEqual({ ...run.rule }, { ...first.rule })).map((run) => run.name);
  if (different.length > 0) {
    throw new LoadTestInputError("The runs of one report must have the same pass rule.", [
      `the rule of ${different.join(", ")} is not equal to the rule of ${first.name}`,
    ]);
  }
  return first.rule;
}

function introSection(): string[] {
  return [
    REPORT_HEADINGS[0] ?? "",
    "",
    "The script `apps/server/scripts/load-test.ts` writes this file from the run files of the measurement runs. Do not edit this file by hand.",
    "Each measurement run adds one run file, and the script then writes this file again from all run files.",
  ];
}

function measuresSection(): string[] {
  const rows: readonly (readonly [string, string, string])[] = [
    [
      "Event-loop lag",
      "ms",
      "The delay of a 20 ms timer in the server process. The probe in the server records one sample for each call of the timer.",
    ],
    ["RSS", "MiB", "The resident set size of the server process. The probe reads it one time each second. The table gives the maximum of the window."],
    ["Heap used", "MiB", "The used V8 heap of the server process. The probe reads it one time each second. The table gives the maximum of the window."],
    [
      "Mic frame lateness",
      "ms",
      "The time from the planned send time of a 640 B mic frame to its real send time in the load generator.",
    ],
    [
      "Response time",
      "ms",
      `The time from the send of the last voiced mic frame of a turn (\`t0_seq\`) to the arrival of the first reply audio frame. The nominal value with the fake adapters is ${NOMINAL_RESPONSE_MS} ms.`,
    ],
    ["`total_ms`", "ms", "The server value of `turn_metrics`: from the last voiced mic frame to the first `agent_audio` frame that the server sends."],
    ["`vad_end_ms`", "ms", "The server value of `turn_metrics`: from the last voiced mic frame to the end decision of the VAD."],
    [
      "CPU",
      "% of one logical processor",
      "The user and system CPU time of the server process in the window, divided by the length of the window. 100 % is one logical processor.",
    ],
    [
      "ELU",
      "ratio from 0 to 1",
      "The event-loop utilization of the server process in the window: the active time divided by the sum of the active time and the idle time.",
    ],
  ];
  return [
    REPORT_HEADINGS[1] ?? "",
    "",
    "Each step has one measurement window. All numbers of a step come from its window only.",
    "",
    HEADER_MEASURES,
    separatorOf(HEADER_MEASURES),
    ...rows.map((values) => row(values)),
    "",
    "The percentiles use the nearest-rank method. The value n is the sample size. A cell with n/a has no sample.",
  ];
}

function passRuleSection(rule: PassRule): string[] {
  return [
    REPORT_HEADINGS[2] ?? "",
    "",
    "A step with N concurrent calls passes only if each of these conditions is true. A value equal to its limit passes.",
    "",
    ...describeRule(rule).map((sentence, i) => `${i + 1}. ${sentence}`),
    "",
    "A step with an absent statistic fails. For example, a step with no response time sample fails condition 9.",
    "The result of a run is the largest N that passes below the smallest N that fails.",
    "The result of the report is the minimum of the results of the runs.",
    "",
    "The file `apps/server/scripts/load-test/rule.ts` sets the pass rule. Each run file holds a copy of the rule, and all runs of this report have the same rule.",
  ];
}

function methodSection(): string[] {
  return [
    REPORT_HEADINGS[3] ?? "",
    "",
    "The script starts the server as a child process with `VOICE_ADAPTERS=fake`, `VAD_PROVIDER=silero` and `VOICE_MODE=agent`.",
    "Thus STT, LLM and TTS are fake adapters with fixed delays, and the VAD is the real Silero model.",
    "The server accepts connections on 127.0.0.1 only.",
    "",
    "Each simulated call sends `POST /sessions`, opens `/ws/voice` and sends `session_start`.",
    "After `session_ready`, the call sends one 640 B mic frame each 20 ms.",
    "The mic audio is the fixture WAV of the run in a loop, and each call starts at a different position in the fixture.",
    "The call reads the agent audio and sends `playback_done` after each reply.",
    `With the fake adapters, the nominal response time is ${NOMINAL_RESPONSE_MS} ms.`,
    "This is 576 ms of VAD end silence, plus 80 ms for STT, 20 ms for LLM and 20 ms for TTS.",
    "",
    "Each step uses a new server process, so no step gets the state of an earlier step.",
    "The load generator starts the N calls during a ramp time. Then it waits for `session_ready` of each call and for a settle time.",
    "Then the measurement window of the step starts. Each step has one window, and the run file gives its length.",
    "",
    "The step plan starts at a small N and multiplies N by a factor until a step fails.",
    "The plan stops at its maximum N if no step fails.",
    "After the first step that fails, a binary search finds the largest N that passes.",
    "A run also stops at its time limit.",
    "",
    "A probe in the server process measures the event-loop lag, the memory, the CPU time and the ELU.",
    "The probe sends these numbers to the script through the IPC channel of the child process, one time each second.",
    "The server has no new HTTP route for the probe.",
    "Before the calls start, the script limits the server process to one logical processor, or to the logical processors of the option `--cpus`.",
    "The Core limit row of each run tells how.",
    "The option `--vad-workers` sets the variable `VAD_WORKERS` of the server process.",
    "With 0, the Silero inference runs on the main thread of the server.",
    "With 1 or more, the inference runs in that number of worker threads.",
    "",
    "Run `pnpm load-test --help` for the options of the script.",
  ];
}

const STOP_REASON_TEXT = {
  resolved: "resolved",
  max_reached: "max_reached",
  time_limit: "time_limit",
} as const;

function lowerLimitSentences(run: LoadTestRun, k: number): string[] {
  const sentences: string[] = [];
  const limit = `${callsText(run.result.maxPassingCalls)} ${nText(1)}`;
  if (run.result.stopReason === "max_reached") {
    sentences.push(`Run ${k}: each step up to the maximum N of the step plan passed. Thus ${limit} is a lower limit of the capacity.`);
  }
  if (run.result.stopReason === "time_limit") {
    sentences.push(`Run ${k}: the time limit stopped the search before its end. Thus ${limit} is a lower limit of the capacity.`);
  }
  if (run.result.generatorLimited) {
    sentences.push(
      `Run ${k}: at the smallest N that fails, only condition 11 (mic frame lateness) failed. The load generator was late. Thus ${limit} is a lower limit of the capacity.`,
    );
  }
  return sentences;
}

function resultSection(runs: readonly LoadTestRun[]): string[] {
  const headline = headlineOf(runs);
  const lines = [REPORT_HEADINGS[4] ?? "", "", resultLine(headline), ""];
  if (headline.kind === "one_core") {
    lines.push(
      "This number is the minimum of the results of the runs with 0 VAD workers.",
      "Each of these runs had a limit of one logical processor.",
    );
  } else if (headline.kind === "no_one_core_claim") {
    lines.push(
      "This report claims no result for one core.",
      "A run with 0 VAD workers had no limit of one logical processor, or no such run exists.",
    );
  } else {
    lines.push("This report has no run file.");
    return lines;
  }
  lines.push("", "Each row of the next table gives the result of one run (n = 1 run).", "", HEADER_RESULT, separatorOf(HEADER_RESULT));
  runs.forEach((run, i) => {
    lines.push(
      row([
        String(i + 1),
        dateUtc(run.startedAt),
        coreLimitCell(run),
        String(run.result.maxPassingCalls),
        run.result.firstFailingCalls === null ? "none" : String(run.result.firstFailingCalls),
        STOP_REASON_TEXT[run.result.stopReason],
      ]),
    );
  });
  lines.push(
    "",
    "The stop reason resolved tells that the search found the smallest N that fails.",
    "The stop reason max_reached tells that each step up to the maximum N passed.",
    "The stop reason time_limit tells that the time limit stopped the search.",
  );
  const configs = configResultsOf(runs);
  lines.push(
    "",
    "The next table gives the result of each config.",
    "A config is the number of VAD workers and the number of logical processors of the core limit.",
    "",
    HEADER_CONFIG,
    separatorOf(HEADER_CONFIG),
    ...configs.map((config) =>
      row([
        String(config.vadWorkers),
        config.processors === null ? "none" : String(config.processors),
        String(config.runNumbers.length),
        config.runNumbers.join(", "),
        String(config.calls),
        config.runResults.join(", "),
      ]),
    ),
    "",
    "The result of a config is the minimum of the results of its runs.",
    "The value n is the number of runs of the config.",
    "The default core limit of the load test is one logical processor.",
    "A command with no `--cpus` option uses this default.",
  );
  const comparison = comparisonSentencesOf(configs);
  if (comparison.length > 0) lines.push("", ...comparison);
  const lower = runs.flatMap((run, i) => lowerLimitSentences(run, i + 1));
  if (lower.length > 0) lines.push("", ...lower);
  return lines;
}

/** The Core limit cell of the table of the runs. */
function coreLimitCell(run: LoadTestRun): string {
  const count = processorCountOf(run);
  if (count === null) return run.affinity.limited ? "one core" : "none";
  return count === 1 ? "one core" : `${count} logical processors`;
}

/** "0", "0 and 2" or "0, 2 and 4". */
function listText(values: readonly number[]): string {
  const texts = values.map(String);
  if (texts.length <= 1) return texts.join("");
  return `${texts.slice(0, -1).join(", ")} and ${texts[texts.length - 1] ?? ""}`;
}

/** The processors of a core limit: "logical processor 0", or "logical processors 0, 2 and 4" for 2 or more. */
function processorText(affinity: AffinityResult): string {
  const indexes = affinity.cpuIndexes === undefined ? [] : [...affinity.cpuIndexes].sort((a, b) => a - b);
  if (indexes.length >= 2) return `logical processors ${listText(indexes)}`;
  return `logical processor ${affinity.cpuIndex === null ? "unknown" : String(affinity.cpuIndex)}`;
}

/** The config of a run, for example "0 VAD workers, one logical processor". */
function configText(run: LoadTestRun): string {
  const workers = vadWorkersOf(run);
  const count = processorCountOf(run);
  const processors = count === null ? "no core limit" : count === 1 ? "one logical processor" : `${count} logical processors`;
  return `${workers} VAD ${workers === 1 ? "worker" : "workers"}, ${processors}`;
}

function coreLimitText(affinity: AffinityResult): string {
  const processor = processorText(affinity);
  if (!affinity.limited) return `None. The script did not limit the server process. Reason: ${affinity.detail}`;
  if (affinity.method === "windows-processor-affinity") {
    return `Windows processor affinity. The script set the affinity of the server process to ${processor}, and it read the value back. ${affinity.detail}`;
  }
  if (affinity.method === "linux-taskset") {
    return `Linux taskset. The script set the CPU list of the server process to ${processor} with taskset, and it read the value back. ${affinity.detail}`;
  }
  return `Limited to ${processor}. ${affinity.detail}`;
}

function runSection(run: LoadTestRun, k: number): string[] {
  const { machine, config } = run;
  const plan = config.plan;
  const facts: readonly (readonly [string, string])[] = [
    ["Name", run.name],
    ["Date (UTC)", dateUtc(run.startedAt)],
    ["Duration", seconds(run.durationMs)],
    ["Command", run.command.replace(/`/g, "")],
    ["CPU model", machine.cpuModel],
    ["Logical processors", String(machine.logicalCores)],
    ["OS", machine.os],
    ["Node.js", machine.nodeVersion],
    ["Total memory", `${machine.totalMemoryMiB} MiB`],
    ["CPU load before the run", machine.cpuLoadBeforePercent === null ? "not measured" : `${machine.cpuLoadBeforePercent} % of all logical processors`],
    ["Core limit", coreLimitText(run.affinity)],
    ["Fixture", `${config.fixture} (${seconds(config.fixtureMs)}, in a loop)`],
    ["Window of each step", `${seconds(config.windowMs)}, after a ramp of ${seconds(config.rampMs)} and a settle time of ${seconds(config.settleMs)}`],
    [
      "Step plan",
      `start ${plan.start}, factor ${plan.factor}, maximum ${plan.max}, resolution ${plan.resolution}, time limit ${seconds(config.timeLimitMs)}`,
    ],
  ];
  const lines = [`### Run ${k}`, "", `Config of this run: ${configText(run)}.`, "", HEADER_FACTS, separatorOf(HEADER_FACTS), ...facts.map((values) => row(values)), ""];
  lines.push("Table A gives the numbers of the pass rule for each step.", "", HEADER_A, separatorOf(HEADER_A));
  for (const step of run.steps) {
    const s = step.stats;
    lines.push(
      row([
        String(step.calls),
        step.passed ? "pass" : "fail",
        step.failures.length === 0 ? "none" : step.failures.map((failure) => failure.code).join(", "),
        String(s.turns),
        numberCell(s.responseMs.p50),
        numberCell(s.responseMs.p95),
        numberCell(s.sendLatenessMs.p99),
        String(s.sendLatenessMs.n),
      ]),
    );
  }
  lines.push("", "Table B gives the numbers of the server process for each step.", "", HEADER_B, separatorOf(HEADER_B));
  for (const step of run.steps) {
    const s = step.stats;
    lines.push(
      row([
        String(step.calls),
        numberCell(s.lagMs.p50),
        numberCell(s.lagMs.p99),
        String(s.lagMs.n),
        numberCell(s.rssMaxMiB),
        numberCell(s.heapUsedMaxMiB),
        String(s.memorySamples),
        numberCell(s.cpuPercent),
        numberCell(s.eventLoopUtilization),
        numberCell(s.totalMs.p95),
        numberCell(s.vadEndMs.p95),
      ]),
    );
  }
  return lines;
}

function runsSection(runs: readonly LoadTestRun[]): string[] {
  const lines = [REPORT_HEADINGS[5] ?? "", ""];
  if (runs.length === 0) {
    lines.push("This report has no run file.");
    return lines;
  }
  lines.push("Each run has a table of facts, table A and table B. Each table has one row for each step, in the sequence of the run.");
  runs.forEach((run, i) => lines.push("", ...runSection(run, i + 1)));
  return lines;
}

function noteText(note: string | null): string {
  if (note === null) return "No note.";
  const parts = note
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return parts.length === 0 ? "No note." : parts.join(" ");
}

function limitsSection(runs: readonly LoadTestRun[]): string[] {
  const lines = [
    REPORT_HEADINGS[6] ?? "",
    "",
    "- STT, LLM and TTS are fake adapters with fixed delays. Thus the result shows the limit of the server code and of Silero VAD only.",
    "- One core is one logical processor, which is one hardware thread. The OS can run other programs on the second hardware thread of the same core.",
    "- The load generator runs on the same machine as the server, and it uses one logical processor fully.",
    "- The network is the loopback interface (127.0.0.1), with no delay and no loss.",
    "- Each call sends one fixture in a loop. Thus a call has more turns in a minute than a real call.",
    "- Each step has one window only, and the window is short.",
    "- The search assumes that each N above an N that fails also fails.",
    "- On Windows, a timer of an idle Node.js process can be late by approximately 16 ms. Thus the event-loop lag of an idle server is not 0.",
    "- The method does not measure real adapters or the memory growth in a long call.",
    "- The event-loop lag and the ELU are values of the main thread. They do not show the load of a VAD worker thread.",
    "- The CPU value is the sum of all threads of the server process. Thus it can be more than 100 % with VAD workers.",
    "- Two logical processors can be the two hardware threads of one core. The Core limit row of each run gives the indexes.",
    "- The script reads the run files of one directory only. It does not read a directory below that directory.",
    "- A comparison of two configs uses the minimum result of each config. With a small n, a difference can come from the load of the machine.",
    "- A config with more logical processors gives more CPU time to all threads of the server process. Thus a gain does not prove that the VAD workers are the cause.",
  ];
  if (runs.length > 0) {
    lines.push("", "The conditions of each run follow. The note of a run comes from the note file of its command.", "");
    runs.forEach((run, i) => {
      const load = run.machine.cpuLoadBeforePercent;
      const loadText =
        load === null ? "The CPU load of the machine before the run was not measured." : `The CPU load of the machine before the run was ${load} %.`;
      lines.push(cellLine(`- Run ${i + 1}: ${loadText} ${noteText(run.note)}`));
    });
  }
  return lines;
}

/** One line of text: no line break. */
function cellLine(text: string): string {
  return text.replace(/\r?\n/g, " ");
}

/**
 * The text of docs/capacity-report.md for these runs.
 * @throws LoadTestInputError if two runs have rule objects that are not deep-equal.
 */
export function renderCapacityReport(runs: readonly LoadTestRun[]): string {
  const sorted = sortRuns(runs);
  const rule = ruleOf(sorted);
  const sections = [
    introSection(),
    measuresSection(),
    passRuleSection(rule),
    methodSection(),
    resultSection(sorted),
    runsSection(sorted),
    limitsSection(sorted),
  ];
  const text = sections.map((lines) => lines.join("\n")).join("\n\n");
  return `${text.replace(/\r/g, "").replace(/\n+$/, "")}\n`;
}
