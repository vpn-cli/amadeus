// Locked test of subtask S2 (run 20261224-0930-loadtest). The verifier wrote it before the code.
import { describe, expect, it } from "vitest";
import { DEFAULT_STEP_PLAN, type StepPlanConfig, nextCallCount } from "./plan.js";
import { REPORT_HEADINGS, headlineOf, renderCapacityReport, resultLine } from "./report.js";
import { PASS_RULE, type RuleFailureCode, describeRule, evaluateStep } from "./rule.js";
import { LoadTestInputError, type LoadTestRun, type LoadTestStep, buildRunResult } from "./run-file.js";
import type { AffinityResult, StepStats } from "./types.js";

const CONDITIONS = [
  "Other programs ran on this machine during the run: a second project of the owner and the agent processes of the workflow run.",
  "The machine was not idle, so the result is for a machine that is not idle.",
  "On an idle machine, the result can be higher.",
  "No other check of this repository ran during the run, because the run had the exclusive lock of the check tool.",
  "Before the first run, a prototype of the script ran steps of 1, 8, 32 and 64 calls on this machine.",
  "The limits of 900 ms, 50 ms and 10 ms were set before the prototype ran.",
  "Each other value of the pass rule was set before the first run.",
].join("\n");

const HEADER_MEASURES = "| Measure | Unit | Definition |";
const HEADER_RESULT = "| Run | Date (UTC) | Core limit | Largest N that passes | Smallest N that fails | Stop reason |";
const HEADER_FACTS = "| Item | Value |";
const HEADER_A =
  "| Calls | Verdict | Failed rules | Turns (n) | Response time p50 (ms) | Response time p95 (ms) | Mic frame lateness p99 (ms) | Mic frames (n) |";
const HEADER_B =
  "| Calls | Event-loop lag p50 (ms) | Event-loop lag p99 (ms) | Lag samples (n) | RSS max (MiB) | Heap used max (MiB) | Memory samples (n) | CPU (%) | ELU | `total_ms` p95 (ms) | `vad_end_ms` p95 (ms) |";
const MEASURES = ["Event-loop lag", "RSS", "Heap used", "Mic frame lateness", "Response time", "`total_ms`", "`vad_end_ms`", "CPU", "ELU"];
const UNITS = ["ms", "MiB", "MiB", "ms", "ms", "ms", "ms", "% of one logical processor", "ratio from 0 to 1"];
const FACTS = [
  "Name",
  "Date (UTC)",
  "Duration",
  "Command",
  "CPU model",
  "Logical processors",
  "OS",
  "Node.js",
  "Total memory",
  "CPU load before the run",
  "Core limit",
  "Fixture",
  "Window of each step",
  "Step plan",
];
const FORBIDDEN = ["ensure", "verify", "utilize", "leverage", "commence", "initiate", "terminate", "facilitate", "perform"];

const r1 = (value: number): number => Math.round(value * 10) / 10;

/** Statistics of one step. A step that fails gets a value above the limit of failCode only. */
function sampleStats(calls: number, passes: boolean, failCode: RuleFailureCode): StepStats {
  const windowMs = 30000;
  const turns = calls * 9;
  const lag = passes || failCode !== "lag_p99" ? r1(14.9 + calls * 0.3) : r1(52 + calls * 0.1);
  const late = passes || failCode !== "generator_late" ? r1(0.1 + calls * 0.01) : r1(11 + calls * 0.01);
  return {
    calls,
    callsReady: calls,
    callsOpenAtEnd: calls,
    callsWithTurn: calls,
    errorEvents: 0,
    audioDefects: 0,
    serverExited: false,
    windowAborted: false,
    turns,
    turnsOk: turns,
    responseMs: { n: turns, p50: r1(705 + calls * 0.2), p95: r1(720 + calls * 0.5), p99: r1(730 + calls * 0.6), max: r1(740 + calls * 0.7) },
    totalMs: { n: turns, p50: r1(700 + calls * 0.2), p95: r1(715 + calls * 0.5), p99: r1(725 + calls * 0.6), max: r1(735 + calls * 0.7) },
    vadEndMs: { n: turns, p50: 580, p95: r1(590 + calls * 0.2), p99: r1(600 + calls * 0.3), max: r1(610 + calls * 0.4) },
    sendLatenessMs: { n: (calls * windowMs) / 20, p50: 0.1, p95: r1(late / 2), p99: late, max: r1(late * 3) },
    lagMs: { n: Math.round(windowMs / 27) + calls, p50: r1(lag / 3), p95: r1(lag * 0.8), p99: lag, max: r1(lag * 2) },
    rssMaxMiB: r1(160 + calls * 1.7),
    heapUsedMaxMiB: r1(40 + calls * 0.4),
    memorySamples: 30,
    cpuPercent: r1(Math.min(99.5, 5 + calls * 0.9)),
    eventLoopUtilization: Math.round(Math.min(0.995, 0.03 + calls * 0.009) * 1000) / 1000,
    windowMs,
  };
}

const LIMITED: AffinityResult = {
  requested: "one-core",
  limited: true,
  method: "windows-processor-affinity",
  cpuIndex: 0,
  detail: "The read-back of the processor affinity was 1.",
};
const NOT_LIMITED: AffinityResult = { requested: "none", limited: false, method: "none", cpuIndex: null, detail: "not requested" };

interface SampleOptions {
  readonly name: string;
  readonly startedAt: string;
  readonly capacity: number;
  readonly load: number;
  readonly plan?: StepPlanConfig;
  readonly failCode?: RuleFailureCode;
  readonly affinity?: AffinityResult;
  readonly note?: string | null;
  readonly maxSteps?: number;
}

/** A run file that agrees with the pass rule and the step plan. maxSteps cuts the search (a time limit). */
function sampleRun(options: SampleOptions): LoadTestRun {
  const plan = options.plan ?? DEFAULT_STEP_PLAN;
  const failCode = options.failCode ?? "lag_p99";
  const steps: LoadTestStep[] = [];
  for (;;) {
    if (options.maxSteps !== undefined && steps.length >= options.maxSteps) break;
    const calls = nextCallCount(plan, steps);
    if (calls === null) break;
    const stats = sampleStats(calls, calls <= options.capacity, failCode);
    const verdict = evaluateStep(stats);
    steps.push({ calls, serverPid: 10000 + steps.length * 4, passed: verdict.passed, failures: verdict.failures, stats });
  }
  return {
    version: 1,
    name: options.name,
    startedAt: options.startedAt,
    durationMs: 498000,
    command: `pnpm load-test --name=${options.name} --note-file=docs/capacity-runs/conditions.txt`,
    note: options.note === undefined ? CONDITIONS : options.note,
    machine: {
      cpuModel: "AMD Ryzen 7 6800H with Radeon Graphics",
      logicalCores: 16,
      os: "Windows_NT 10.0.26300 x64",
      nodeVersion: "v24.24.0",
      totalMemoryMiB: 15629,
      cpuLoadBeforePercent: options.load,
    },
    affinity: options.affinity ?? LIMITED,
    config: {
      fixture: "fixtures/audio/speech-normal.wav",
      fixtureMs: 13300,
      windowMs: 30000,
      rampMs: 2000,
      settleMs: 3000,
      timeLimitMs: 840000,
      plan,
      serverEnv: { VOICE_ADAPTERS: "fake", VAD_PROVIDER: "silero", VOICE_MODE: "agent" },
    },
    rule: PASS_RULE,
    steps,
    result: buildRunResult(plan, steps),
  };
}

/** The 2 sample runs: results 106 and 96. The later run has a name that sorts first. */
const EARLY = sampleRun({ name: "zeta-run", startedAt: "2026-12-24T10:15:30.000Z", capacity: 106, load: 37.5 });
const LATE = sampleRun({ name: "alpha-run", startedAt: "2026-12-24T10:25:10.000Z", capacity: 96, load: 41 });
const TEXT = renderCapacityReport([EARLY, LATE]);
const LINES = TEXT.split("\n");

function lineIndex(lines: readonly string[], line: string): number {
  const index = lines.indexOf(line);
  expect(index, `line not found: ${line}`).toBeGreaterThanOrEqual(0);
  return index;
}

/** The lines from the heading to the next heading of the same or a higher level. */
function section(text: string, heading: string): string[] {
  const lines = text.split("\n");
  const start = lineIndex(lines, heading);
  const level = /^#+/.exec(heading)?.[0].length ?? 1;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const hashes = /^(#+) /.exec(lines[i] ?? "");
    if (hashes !== null && (hashes[1] ?? "").length <= level) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end);
}

function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

/** The body rows of the table with this header line: the lines that start with '|' after the separator row. */
function tableRows(lines: readonly string[], header: string): string[][] {
  const start = lineIndex(lines, header);
  const separator = cells(lines[start + 1] ?? "");
  expect(separator.length).toBeGreaterThan(0);
  for (const cell of separator) expect(cell).toMatch(/^:?-+:?$/);
  const rows: string[][] = [];
  for (let i = start + 2; i < lines.length && (lines[i] ?? "").startsWith("|"); i += 1) rows.push(cells(lines[i] ?? ""));
  return rows;
}

function factValue(lines: readonly string[], item: string): string {
  const row = tableRows(lines, HEADER_FACTS).find((row) => row[0] === item);
  expect(row, `fact row ${item}`).toBeDefined();
  return row?.[1] ?? "";
}

/** Prose sentences, by the count rules of the evals: table rows, headings and code blocks are not counted. */
function sentencesOf(markdown: string): string[] {
  const units: string[] = [];
  let current: string | null = null;
  let fence = false;
  const flush = (): void => {
    if (current !== null && current.trim() !== "") units.push(current.trim());
    current = null;
  };
  for (const raw of markdown.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("```")) {
      fence = !fence;
      flush();
      continue;
    }
    if (fence) continue;
    if (line === "" || line.startsWith("|") || line.startsWith("#")) {
      flush();
      continue;
    }
    const item = /^(?:[-*+]|\d+\.)\s+(.*)$/.exec(line);
    if (item !== null) {
      flush();
      current = item[1] ?? "";
    } else current = current === null ? line : `${current} ${line}`;
  }
  flush();
  const plain = (text: string): string => text.replace(/`[^`\n]*`/g, "CODE").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  return units.flatMap((unit) => plain(unit).split(/(?<=[.!?])\s+/)).filter((sentence) => sentence.trim() !== "");
}
const wordCount = (sentence: string): number => sentence.split(/\s+/).filter((word) => /[A-Za-z0-9]/.test(word)).length;

describe("headlineOf and resultLine", () => {
  it("gives the minimum for one core, no claim, or no measurement", () => {
    expect(headlineOf([EARLY, LATE])).toEqual({ kind: "one_core", calls: 96, runs: 2 });
    expect(headlineOf([EARLY, { ...LATE, affinity: NOT_LIMITED }])).toEqual({ kind: "no_one_core_claim" });
    expect(headlineOf([])).toEqual({ kind: "no_measurement" });
    expect(resultLine({ kind: "one_core", calls: 96, runs: 2 })).toBe("Result: 96 concurrent calls on one core (n = 2 runs).");
    expect(resultLine({ kind: "one_core", calls: 96, runs: 1 })).toBe("Result: 96 concurrent calls on one core (n = 1 run).");
    expect(resultLine({ kind: "no_one_core_claim" })).toBe("Result: no result for one core.");
    expect(resultLine({ kind: "no_measurement" })).toBe("Result: no measurement.");
  });
});

describe("renderCapacityReport: layout and result", () => {
  it("has each heading one time, in sequence", () => {
    expect([...REPORT_HEADINGS]).toEqual(["# Capacity report", "## 1. Measures", "## 2. Pass rule", "## 3. Method", "## 4. Result", "## 5. Runs", "## 6. Limits"]);
    let last = -1;
    for (const heading of REPORT_HEADINGS) {
      expect(LINES.filter((line) => line === heading), heading).toHaveLength(1);
      const index = LINES.indexOf(heading);
      expect(index, heading).toBeGreaterThan(last);
      last = index;
    }
  });

  it("has the result line of the minimum, and no result line before section 4", () => {
    expect(LINES).toContain("Result: 96 concurrent calls on one core (n = 2 runs).");
    expect(LINES.filter((line) => line.startsWith("Result:"))).toHaveLength(1);
    const resultHeading = LINES.indexOf("## 4. Result");
    expect(LINES.slice(0, resultHeading).some((line) => line.startsWith("Result:"))).toBe(false);
    expect(section(TEXT, "## 4. Result")).toContain("Result: 96 concurrent calls on one core (n = 2 runs).");
  });

  it("sorts the runs by startedAt for each input sequence", () => {
    for (const text of [renderCapacityReport([EARLY, LATE]), renderCapacityReport([LATE, EARLY])]) {
      const lines = text.split("\n");
      expect(lineIndex(lines, "### Run 1")).toBeLessThan(lineIndex(lines, "### Run 2"));
      expect(factValue(section(text, "### Run 1"), "Name")).toContain("zeta-run");
      expect(factValue(section(text, "### Run 2"), "Name")).toContain("alpha-run");
    }
    expect(renderCapacityReport([LATE, EARLY])).toBe(TEXT);
  });

  it("sorts runs with the same startedAt by name", () => {
    const first = { ...LATE, name: "b-run", startedAt: EARLY.startedAt };
    const second = { ...EARLY, name: "a-run" };
    const text = renderCapacityReport([first, second]);
    expect(factValue(section(text, "### Run 1"), "Name")).toContain("a-run");
    expect(factValue(section(text, "### Run 2"), "Name")).toContain("b-run");
  });

  it("claims no result for one core if one run had no core limit", () => {
    const text = renderCapacityReport([EARLY, { ...LATE, affinity: NOT_LIMITED }]);
    const lines = text.split("\n");
    expect(lines).toContain("Result: no result for one core.");
    expect(lines.some((line) => /^Result: \d+ concurrent calls on one core \(n = \d+ runs?\)\.$/.test(line))).toBe(false);
  });

  it("renders no run with the pass rule of the code", () => {
    const text = renderCapacityReport([]);
    const lines = text.split("\n");
    expect(lines).toContain("Result: no measurement.");
    const items = section(text, "## 2. Pass rule").filter((line) => /^\d+\. /.test(line));
    expect(items).toEqual(describeRule(PASS_RULE).map((sentence, i) => `${i + 1}. ${sentence}`));
    for (const heading of REPORT_HEADINGS) expect(lines.filter((line) => line === heading), heading).toHaveLength(1);
  });

  it("has the result table with one row for each run", () => {
    const rows = tableRows(section(TEXT, "## 4. Result"), HEADER_RESULT);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.length)).toEqual([6, 6]);
    expect(rows.map((row) => row[0])).toEqual(["1", "2"]);
    expect(rows[0]?.[1]).toContain("2026-12-24");
    expect(rows.map((row) => row[2])).toEqual(["one core", "one core"]);
    expect(rows.map((row) => row[3])).toEqual(["106", "96"]);
    expect(rows.map((row) => row[4])).toEqual(["107", "97"]);
    const noLimit = tableRows(renderCapacityReport([EARLY, { ...LATE, affinity: NOT_LIMITED }]).split("\n"), HEADER_RESULT);
    expect(noLimit[1]?.[2]).toBe("none");
    const maxRun = sampleRun({ name: "max-run", startedAt: "2026-12-24T11:00:00.000Z", capacity: 1000, load: 20, plan: { start: 8, factor: 2, max: 32, resolution: 1 } });
    const maxRows = tableRows(renderCapacityReport([maxRun]).split("\n"), HEADER_RESULT);
    expect(maxRows[0]?.[4]).toBe("none");
  });
});

describe("renderCapacityReport: tables", () => {
  it("has each table header exactly", () => {
    for (const header of [HEADER_MEASURES, HEADER_RESULT, HEADER_FACTS, HEADER_A, HEADER_B]) expect(LINES, header).toContain(header);
  });

  it("has the Measures table with 9 rows", () => {
    const rows = tableRows(section(TEXT, "## 1. Measures"), HEADER_MEASURES);
    expect(rows.map((row) => row[0])).toEqual(MEASURES);
    expect(rows.map((row) => row[1])).toEqual(UNITS);
    for (const row of rows) expect((row[2] ?? "").length, row[0]).toBeGreaterThan(0);
    expect(rows[4]?.[2]).toContain("696 ms");
  });

  it("has one row in table A and in table B for each step, in the sequence of the run", () => {
    for (const [k, run] of [EARLY, LATE].entries()) {
      const lines = section(TEXT, `### Run ${k + 1}`);
      const facts = tableRows(lines, HEADER_FACTS);
      expect(facts.map((row) => row[0])).toEqual(FACTS);
      const rowsA = tableRows(lines, HEADER_A);
      const rowsB = tableRows(lines, HEADER_B);
      expect(rowsA.map((row) => row[0])).toEqual(run.steps.map((s) => String(s.calls)));
      expect(rowsB.map((row) => row[0])).toEqual(run.steps.map((s) => String(s.calls)));
      for (const row of rowsA) expect(row).toHaveLength(8);
      for (const row of rowsB) expect(row).toHaveLength(11);
      for (const [i, s] of run.steps.entries()) {
        const row = rowsA[i] ?? [];
        expect(row[1]).toBe(s.passed ? "pass" : "fail");
        expect(row[2]).toBe(s.failures.length === 0 ? "none" : s.failures.map((f) => f.code).join(", "));
        expect(row[3]).toBe(String(s.stats.turns));
        expect(row[7]).toBe(String(s.stats.sendLatenessMs.n));
        expect(rowsB[i]?.[3]).toBe(String(s.stats.lagMs.n));
        expect(rowsB[i]?.[6]).toBe(String(s.stats.memorySamples));
      }
    }
  });

  it("writes n/a for a null number", () => {
    const base = sampleRun({ name: "null-run", startedAt: "2026-12-24T11:00:00.000Z", capacity: 0, load: 20, plan: { start: 1, factor: 2, max: 1, resolution: 1 } });
    const first = base.steps[0];
    if (first === undefined) throw new Error("no step");
    const empty = { n: 0, p50: null, p95: null, p99: null, max: null };
    const stats: StepStats = { ...first.stats, responseMs: empty, cpuPercent: null, rssMaxMiB: null };
    const run: LoadTestRun = { ...base, steps: [{ ...first, stats }] };
    const lines = section(renderCapacityReport([run]), "### Run 1");
    const rowA = tableRows(lines, HEADER_A)[0] ?? [];
    expect(rowA[4]).toBe("n/a");
    expect(rowA[5]).toBe("n/a");
    const rowB = tableRows(lines, HEADER_B)[0] ?? [];
    expect(rowB[4]).toBe("n/a");
    expect(rowB[7]).toBe("n/a");
  });
});

describe("renderCapacityReport: pass rule and method", () => {
  it("lists the 11 sentences of describeRule in section 2", () => {
    const lines = section(TEXT, "## 2. Pass rule");
    const items = lines.filter((line) => /^\d+\. /.test(line));
    expect(items).toEqual(describeRule(PASS_RULE).map((sentence, i) => `${i + 1}. ${sentence}`));
    const text = lines.join("\n");
    expect(text).toMatch(/absent/i);
    expect(text).toContain("largest");
    expect(text).toContain("minimum");
  });

  it("describes the method in section 3", () => {
    const text = section(TEXT, "## 3. Method").join("\n");
    for (const part of [
      "VOICE_ADAPTERS=fake",
      "VAD_PROVIDER=silero",
      "VOICE_MODE=agent",
      "POST /sessions",
      "/ws/voice",
      "session_start",
      "session_ready",
      "640 B",
      "20 ms",
      "IPC",
      "696 ms",
      "`pnpm load-test --help`",
    ]) {
      expect(text, part).toContain(part);
    }
  });
});

describe("renderCapacityReport: run sections", () => {
  it("shows the machine, the date and the command of each run", () => {
    for (const [k, run] of [EARLY, LATE].entries()) {
      const lines = section(TEXT, `### Run ${k + 1}`);
      const text = lines.join("\n");
      expect(text).toContain(run.machine.cpuModel);
      expect(text).toContain(String(run.machine.logicalCores));
      expect(text).toContain(run.machine.os);
      expect(text).toContain(run.machine.nodeVersion);
      expect(factValue(lines, "Name")).toContain(run.name);
      expect(factValue(lines, "Date (UTC)")).toContain(run.startedAt.slice(0, 10));
      expect(factValue(lines, "Date (UTC)")).toContain(run.startedAt.slice(11, 19));
      expect(factValue(lines, "CPU model")).toContain(run.machine.cpuModel);
      expect(factValue(lines, "Logical processors")).toContain(String(run.machine.logicalCores));
      expect(factValue(lines, "OS")).toContain(run.machine.os);
      expect(factValue(lines, "Node.js")).toContain(run.machine.nodeVersion);
      const command = factValue(lines, "Command");
      expect(command).toContain(run.command);
      expect(command).not.toContain("`");
      expect(factValue(lines, "Fixture")).toContain(run.config.fixture);
    }
  });

  it("says how the core limit was made", () => {
    const windows = factValue(section(TEXT, "### Run 1"), "Core limit");
    expect(windows).toContain("Windows processor affinity");
    expect(windows).toContain("logical processor 0");
    const linuxRun: LoadTestRun = {
      ...LATE,
      affinity: { requested: "one-core", limited: true, method: "linux-taskset", cpuIndex: 2, detail: "taskset read-back 2" },
    };
    const linux = factValue(section(renderCapacityReport([EARLY, linuxRun]), "### Run 2"), "Core limit");
    expect(linux).toContain("taskset");
    expect(linux).toContain("logical processor 2");
    const none = factValue(section(renderCapacityReport([EARLY, { ...LATE, affinity: NOT_LIMITED }]), "### Run 2"), "Core limit");
    expect(none.startsWith("None.")).toBe(true);
    expect(none).toContain("not requested");
  });
});

describe("renderCapacityReport: lower limit", () => {
  const resolved = EARLY;
  const maxReached = sampleRun({ name: "max-run", startedAt: "2026-12-24T11:00:00.000Z", capacity: 1000, load: 20, plan: { start: 8, factor: 2, max: 32, resolution: 1 } });
  const timeLimit = sampleRun({ name: "time-run", startedAt: "2026-12-24T11:00:00.000Z", capacity: 1000, load: 20, maxSteps: 2 });
  const generator = sampleRun({ name: "gen-run", startedAt: "2026-12-24T11:00:00.000Z", capacity: 15, load: 20, failCode: "generator_late" });

  it("has sample runs with the expected results", () => {
    expect(maxReached.result.stopReason).toBe("max_reached");
    expect(timeLimit.result.stopReason).toBe("time_limit");
    expect(generator.result).toEqual({ maxPassingCalls: 15, firstFailingCalls: 16, stopReason: "resolved", generatorLimited: true });
  });

  for (const [label, run] of [
    ["max_reached", maxReached],
    ["time_limit", timeLimit],
    ["generatorLimited", generator],
  ] as const) {
    it(`adds a lower limit sentence for ${label}`, () => {
      const text = section(renderCapacityReport([resolved, run]), "## 4. Result").join("\n");
      expect(text).toContain("lower limit");
      expect(text).toContain(` calls (n = 1 run) is a lower limit of the capacity.`);
    });
  }

  it("has no lower limit text for 2 resolved runs", () => {
    expect(section(TEXT, "## 4. Result").join("\n")).not.toContain("lower limit");
  });
});

describe("renderCapacityReport: limits", () => {
  it("has one bullet for each run with the CPU load and the note", () => {
    const lines = section(TEXT, "## 6. Limits");
    const bullets = lines.filter((line) => line.startsWith("- "));
    expect(bullets.filter((line) => !/^- Run \d+:/.test(line)).length).toBeGreaterThanOrEqual(5);
    for (const [k, run] of [EARLY, LATE].entries()) {
      const mine = lines.filter((line) => line.startsWith(`- Run ${k + 1}:`));
      expect(mine).toHaveLength(1);
      const bullet = mine[0] ?? "";
      expect(bullet).toMatch(new RegExp(`(?<![0-9.])${String(run.machine.cpuLoadBeforePercent).replace(".", "\\.")}\\s*%`));
      for (const noteLine of CONDITIONS.split("\n")) expect(bullet).toContain(noteLine);
    }
  });

  it("writes No note. for a null note", () => {
    const text = renderCapacityReport([EARLY, { ...LATE, note: null }]);
    const bullet = section(text, "## 6. Limits").find((line) => line.startsWith("- Run 2:")) ?? "";
    expect(bullet).toContain("No note.");
  });

  it("states the limits of the method", () => {
    const text = section(TEXT, "## 6. Limits")
      .filter((line) => line.startsWith("- ") && !/^- Run \d+:/.test(line))
      .join("\n");
    expect(text).toMatch(/fake/i);
    expect(text).toMatch(/load generator|same machine/i);
    expect(text).toMatch(/loopback|127\.0\.0\.1|localhost/i);
    expect(text).toMatch(/logical processor|hardware thread/i);
  });
});

describe("renderCapacityReport: language and form", () => {
  it("has no sentence of more than 25 words outside the table rows", () => {
    const long = sentencesOf(TEXT).filter((sentence) => wordCount(sentence) > 25);
    expect(long).toEqual([]);
  });

  it("has no apostrophe and none of the forbidden words", () => {
    expect(TEXT).not.toMatch(/['\u2019]/);
    const plain = TEXT.replace(/`[^`\n]*`/g, "CODE");
    for (const word of FORBIDDEN) expect(plain, word).not.toMatch(new RegExp(`\\b${word}\\b`, "i"));
  });

  it("has only the code span pnpm load-test --help as a command", () => {
    const spans = [...TEXT.matchAll(/`([^`\n]+)`/g)].map((match) => (match[1] ?? "").trim());
    const tools = spans.filter((span) => /^(pnpm|npx|node|vitest|eslint|tsc)(\s|$)/.test(span));
    expect(tools.length).toBeGreaterThanOrEqual(1);
    for (const span of tools) expect(span).toBe("pnpm load-test --help");
  });

  it("uses LF line ends, ends with one line feed and gives the same text for the same input", () => {
    expect(TEXT).not.toContain("\r");
    expect(TEXT.endsWith("\n")).toBe(true);
    expect(TEXT.endsWith("\n\n")).toBe(false);
    expect(renderCapacityReport([EARLY, LATE])).toBe(TEXT);
  });

  it("throws LoadTestInputError for runs with different rule objects", () => {
    const other = { ...LATE, rule: { ...PASS_RULE, responseP95MaxMs: 800 } };
    expect(() => renderCapacityReport([EARLY, other])).toThrow(LoadTestInputError);
  });
});
