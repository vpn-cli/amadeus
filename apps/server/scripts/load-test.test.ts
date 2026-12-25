// Locked test of subtask S5 (run 20261224-0930-loadtest). The verifier wrote it before the code.
// The io is a fake in memory: the test starts no process, no server and no socket, and it uses a fake clock.
import path from "node:path";
import { encodePcm16Wav } from "@amadeus/audio";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_FIXTURE,
  DEFAULT_REPORT_FILE,
  DEFAULT_RUNS_DIR,
  DEFAULT_WINDOW_MS,
  LOAD_TEST_EXIT_ERROR,
  LOAD_TEST_EXIT_OK,
  LOAD_TEST_EXIT_TIME_LIMIT,
  LOAD_TEST_EXIT_USAGE,
  LOAD_TEST_USAGE,
  type LoadTestIo,
  runLoadTestCli,
} from "./load-test.js";
import { DEFAULT_STEP_PLAN } from "./load-test/plan.js";
import { PASS_RULE } from "./load-test/rule.js";
import { type LoadTestRun, parseLoadTestRun } from "./load-test/run-file.js";
import { SERVER_ENV_FIXED } from "./load-test/server-process.js";
import type { StepOptions, StepRun } from "./load-test/step.js";
import type { AffinityResult, MachineInfo, StepStats } from "./load-test/types.js";

const REPO = path.resolve("/repo");
const RUNS_DIR = path.resolve(REPO, "docs", "capacity-runs");
const REPORT = path.resolve(REPO, "docs", "capacity-report.md");
const FIXTURE = path.resolve(REPO, "fixtures", "audio", "speech-normal.wav");
/** A silent WAV of 665 frames (13300 ms), 16000 Hz, mono, PCM16. */
const FIXTURE_BYTES = encodePcm16Wav(new Int16Array(665 * 320), 16000);

const LIMITED: AffinityResult = {
  requested: "one-core",
  limited: true,
  method: "windows-processor-affinity",
  cpuIndex: 0,
  detail: "The read-back of the processor affinity was 1.",
};
const NOT_LIMITED: AffinityResult = { requested: "one-core", limited: false, method: "none", cpuIndex: null, detail: "no command for this platform" };
const MACHINE: MachineInfo = {
  cpuModel: "Test CPU",
  logicalCores: 16,
  os: "Windows_NT 10.0.26300 x64",
  nodeVersion: "v24.24.0",
  totalMemoryMiB: 15629,
  cpuLoadBeforePercent: 12.5,
};

/** Stats that pass the pass rule, or that fail only by lag_p99. */
function statsFor(calls: number, passes: boolean): StepStats {
  const turns = calls * 4;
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
    responseMs: { n: turns, p50: 708, p95: 720, p99: 730, max: 740 },
    totalMs: { n: turns, p50: 700, p95: 710, p99: 720, max: 730 },
    vadEndMs: { n: turns, p50: 580, p95: 590, p99: 600, max: 610 },
    sendLatenessMs: { n: calls * 1500, p50: 0.1, p95: 0.2, p99: 0.3, max: 1 },
    lagMs: { n: 1500, p50: 2, p95: 10, p99: passes ? 15 : 60, max: passes ? 20 : 80 },
    rssMaxMiB: 170,
    heapUsedMaxMiB: 50,
    memorySamples: 30,
    cpuPercent: 10,
    eventLoopUtilization: 0.1,
    windowMs: 30000,
  };
}

interface FakeOptions {
  readonly capacity?: number;
  readonly files?: Readonly<Record<string, string>>;
  readonly affinityOf?: (stepIndex: number) => AffinityResult;
  readonly msPerStep?: number;
  readonly rejectAtStep?: number;
}

interface FakeIo extends LoadTestIo {
  readonly files: Map<string, string>;
  readonly writes: string[];
  readonly stepCalls: number[];
  readonly out: string[];
  readonly err: string[];
  stdoutLines(): string[];
  stderrText(): string;
}

function fakeIo(options: FakeOptions = {}): FakeIo {
  const files = new Map<string, string>();
  for (const [file, text] of Object.entries(options.files ?? {})) files.set(path.resolve(file), text);
  const writes: string[] = [];
  const stepCalls: number[] = [];
  const out: string[] = [];
  const err: string[] = [];
  let clock = 5000;
  const notFound = (file: string): Error => Object.assign(new Error(`ENOENT: no such file, open '${file}'`), { code: "ENOENT" });
  const io: FakeIo = {
    files,
    writes,
    stepCalls,
    out,
    err,
    stdoutLines: () => out.join("\n").split(/\r?\n/),
    stderrText: () => err.join("\n"),
    stdout: (text) => {
      out.push(text);
    },
    stderr: (text) => {
      err.push(text);
    },
    repoRoot: REPO,
    now: () => clock,
    wallNow: () => new Date("2026-12-24T10:15:30.000Z"),
    readBytes: (file) => {
      if (path.resolve(file) === FIXTURE) return Promise.resolve(FIXTURE_BYTES);
      return Promise.reject(notFound(file));
    },
    readText: (file) => {
      const text = files.get(path.resolve(file));
      return text === undefined ? Promise.reject(notFound(file)) : Promise.resolve(text);
    },
    writeText: (file, text) => {
      files.set(path.resolve(file), text);
      writes.push(path.resolve(file));
      return Promise.resolve();
    },
    exists: (file) => Promise.resolve(files.has(path.resolve(file)) || path.resolve(file) === FIXTURE),
    listDir: (dir) => {
      const resolved = path.resolve(dir);
      return Promise.resolve([...files.keys()].filter((file) => path.dirname(file) === resolved).map((file) => path.basename(file)));
    },
    runStep: (stepOptions: StepOptions): Promise<StepRun> => {
      const index = stepCalls.length;
      stepCalls.push(stepOptions.calls);
      clock += options.msPerStep ?? 40000;
      if (options.rejectAtStep === index + 1) return Promise.reject(new Error("the fake server did not start"));
      const capacity = options.capacity ?? 106;
      return Promise.resolve({
        stats: statsFor(stepOptions.calls, stepOptions.calls <= capacity),
        serverPid: 30000 + index,
        affinity: options.affinityOf?.(index) ?? LIMITED,
      });
    },
    readMachine: () => Promise.resolve(MACHINE),
  };
  return io;
}

function runFile(io: FakeIo, name: string): LoadTestRun {
  const text = io.files.get(path.resolve(RUNS_DIR, `${name}.json`));
  expect(text, `run file ${name}.json`).toBeDefined();
  return parseLoadTestRun(JSON.parse(text ?? "null"));
}

describe("constants", () => {
  it("has the values of the interface", () => {
    expect([LOAD_TEST_EXIT_OK, LOAD_TEST_EXIT_ERROR, LOAD_TEST_EXIT_USAGE, LOAD_TEST_EXIT_TIME_LIMIT]).toEqual([0, 1, 2, 3]);
    expect(DEFAULT_RUNS_DIR).toBe("docs/capacity-runs");
    expect(DEFAULT_REPORT_FILE).toBe("docs/capacity-report.md");
    expect(DEFAULT_FIXTURE).toBe("fixtures/audio/speech-normal.wav");
    expect(DEFAULT_WINDOW_MS).toBe(30000);
  });
});

describe("--help", () => {
  it("prints the usage and exits with code 0", async () => {
    const io = fakeIo();
    expect(await runLoadTestCli(["--help"], io)).toBe(0);
    expect(io.out.join("\n")).toContain(LOAD_TEST_USAGE);
    expect(io.stepCalls).toEqual([]);
    expect(io.writes).toEqual([]);
  });

  it("names each option in the usage", () => {
    expect(LOAD_TEST_USAGE.startsWith("Usage: pnpm load-test")).toBe(true);
    for (const option of [
      "--help",
      "--report-only",
      "--name",
      "--runs-dir",
      "--report-file",
      "--note-file",
      "--fixture",
      "--start",
      "--factor",
      "--max",
      "--resolution",
      "--window-ms",
      "--affinity",
      "--cpu",
      "--time-limit-ms",
    ]) {
      expect(LOAD_TEST_USAGE, option).toContain(option);
    }
  });
});

describe("usage errors", () => {
  const cases: readonly (readonly [string, readonly string[], Readonly<Record<string, string>>])[] = [
    ["--bogus", ["--bogus"], {}],
    ["--start=0", ["--start=0"], {}],
    ["--start=abc", ["--start=abc"], {}],
    ["--name=Bad_Name", ["--name=Bad_Name"], {}],
    ["--time-limit-ms=840001", ["--time-limit-ms=840001"], {}],
    ["--window-ms=1000", ["--window-ms=1000"], {}],
    ["--affinity=two", ["--affinity=two"], {}],
    ["a run file that exists", ["--name=run-1"], { [path.resolve(RUNS_DIR, "run-1.json")]: "{}\n" }],
    ["--report-only with no run file", ["--report-only"], {}],
  ];
  for (const [label, argv, files] of cases) {
    it(`exits with code 2 and starts no step for ${label}`, async () => {
      const io = fakeIo({ files });
      expect(await runLoadTestCli(argv, io)).toBe(2);
      expect(io.stepCalls).toEqual([]);
      expect(io.writes).toEqual([]);
      expect(io.stderrText().trim().length).toBeGreaterThan(0);
    });
  }
});

describe("measurement", () => {
  it("searches the largest N and writes the run file and the report", async () => {
    const io = fakeIo({ capacity: 106 });
    expect(await runLoadTestCli(["--name=run-1"], io)).toBe(0);
    expect(io.stepCalls).toEqual([8, 16, 32, 64, 128, 96, 112, 104, 108, 106, 107]);
    const run = runFile(io, "run-1");
    expect(run.name).toBe("run-1");
    expect(run.result).toEqual({ maxPassingCalls: 106, firstFailingCalls: 107, stopReason: "resolved", generatorLimited: false });
    expect(run.rule).toEqual(PASS_RULE);
    expect(run.config.serverEnv).toEqual(SERVER_ENV_FIXED);
    expect(run.config.fixture).toBe("fixtures/audio/speech-normal.wav");
    expect(run.config.fixtureMs).toBe(13300);
    expect(run.config.windowMs).toBe(30000);
    expect(run.config.rampMs).toBe(2000);
    expect(run.config.settleMs).toBe(3000);
    expect(run.config.timeLimitMs).toBe(840000);
    expect(run.config.plan).toEqual(DEFAULT_STEP_PLAN);
    expect(run.steps.map((step) => step.calls)).toEqual(io.stepCalls);
    expect(run.steps.map((step) => step.serverPid)).toEqual(io.stepCalls.map((_, i) => 30000 + i));
    expect(run.affinity).toEqual(LIMITED);
    expect(run.durationMs).toBe(11 * 40000);

    const lines = io.stdoutLines();
    expect(lines.filter((line) => line.startsWith("step "))).toHaveLength(11);
    expect(lines).toContain("step 1: calls=8 verdict=pass failed=none");
    expect(lines).toContain("step 5: calls=128 verdict=fail failed=lag_p99");
    expect(lines).toContain("Result of this run: 106");
    expect(lines.filter((line) => line.startsWith("Wrote "))).toHaveLength(2);

    const report = io.files.get(REPORT);
    expect(report).toBeDefined();
    expect((report ?? "").split("\n")).toContain("Result: 106 concurrent calls on one core (n = 1 run).");
  });

  it("claims no result for one core if one step had no core limit", async () => {
    const io = fakeIo({ capacity: 106, affinityOf: (index) => (index === 2 ? NOT_LIMITED : LIMITED) });
    expect(await runLoadTestCli(["--name=run-1"], io)).toBe(0);
    expect(runFile(io, "run-1").affinity.limited).toBe(false);
    expect((io.files.get(REPORT) ?? "").split("\n")).toContain("Result: no result for one core.");
  });

  it("stops the search at the time limit", async () => {
    const io = fakeIo({ capacity: 1000, msPerStep: 100000 });
    expect(await runLoadTestCli(["--name=run-1", "--time-limit-ms=250000", "--window-ms=30000"], io)).toBe(0);
    expect(io.stepCalls).toEqual([8, 16, 32]);
    const run = runFile(io, "run-1");
    expect(run.result.stopReason).toBe("time_limit");
    expect(run.result.maxPassingCalls).toBe(32);
    expect(run.config.timeLimitMs).toBe(250000);
  });

  it("writes no file and exits with code 1 if a step rejects", async () => {
    const io = fakeIo({ rejectAtStep: 2 });
    expect(await runLoadTestCli(["--name=run-1"], io)).toBe(1);
    expect(io.stepCalls).toEqual([8, 16]);
    expect(io.stderrText()).toContain("the fake server did not start");
    expect(io.writes).toEqual([]);
    expect(io.files.has(path.resolve(RUNS_DIR, "run-1.json"))).toBe(false);
    expect(io.files.has(REPORT)).toBe(false);
    expect(io.stdoutLines().some((line) => line.startsWith("Result of this run:"))).toBe(false);
  });
});

describe("--report-only", () => {
  it("writes the report from the run files and starts no step", async () => {
    const io = fakeIo({ capacity: 1000 });
    expect(await runLoadTestCli(["--name=run-a", "--max=16"], io)).toBe(0);
    expect(await runLoadTestCli(["--name=run-b", "--max=16"], io)).toBe(0);
    io.files.delete(REPORT);
    const stepsBefore = io.stepCalls.length;
    expect(await runLoadTestCli(["--report-only"], io)).toBe(0);
    expect(io.stepCalls).toHaveLength(stepsBefore);
    const report = io.files.get(REPORT) ?? "";
    expect(report).toContain("### Run 1");
    expect(report).toContain("### Run 2");
    expect(report.split("\n")).toContain("Result: 16 concurrent calls on one core (n = 2 runs).");
    expect(io.stdoutLines().some((line) => line.startsWith("Wrote "))).toBe(true);
  });

  it("exits with code 2 and names a run file that does not parse", async () => {
    const io = fakeIo({ files: { [path.resolve(RUNS_DIR, "bad.json")]: '{"version": 2}\n' } });
    expect(await runLoadTestCli(["--report-only"], io)).toBe(2);
    expect(io.stderrText()).toContain("bad.json");
    expect(io.files.has(REPORT)).toBe(false);
    expect(io.stepCalls).toEqual([]);
  });
});

describe("run file content", () => {
  it("uses the default name and the start time of the run", async () => {
    const io = fakeIo({ capacity: 1000 });
    expect(await runLoadTestCli(["--max=16"], io)).toBe(0);
    const run = runFile(io, "load-test-20261224-101530");
    expect(run.startedAt).toBe("2026-12-24T10:15:30.000Z");
    expect(run.note).toBeNull();
    expect(run.machine).toEqual(MACHINE);
    expect(run.command).toBe("pnpm load-test --max=16");
  });

  it("keeps the trimmed note and the command with no --", async () => {
    const io = fakeIo({ capacity: 1000, files: { [path.resolve(REPO, "notes", "n.txt")]: "  Line A\nLine B  \n\n" } });
    expect(await runLoadTestCli(["--", "--name=run-1", "--max=64", "--note-file=notes/n.txt"], io)).toBe(0);
    const run = runFile(io, "run-1");
    expect(run.note).toBe("Line A\nLine B");
    expect(run.command).toBe("pnpm load-test --name=run-1 --max=64 --note-file=notes/n.txt");
  });

  it("writes the command of the arguments with one space between them", async () => {
    const io = fakeIo({ capacity: 1000 });
    expect(await runLoadTestCli(["--", "--name=run-1", "--max=64"], io)).toBe(0);
    expect(runFile(io, "run-1").command).toBe("pnpm load-test --name=run-1 --max=64");
  });
});
