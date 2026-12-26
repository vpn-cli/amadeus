// Locked test of subtask S4 (run 20261225-1128-vadpool). The verifier wrote it before the code.
// The io is a fake in memory, as in load-test.test.ts: the test starts no process, no server and no socket.
import path from "node:path";
import { encodePcm16Wav } from "@amadeus/audio";
import { describe, expect, it } from "vitest";
import { LOAD_TEST_USAGE, type LoadTestIo, runLoadTestCli } from "./load-test.js";
import { type LoadTestRun, parseLoadTestRun } from "./load-test/run-file.js";
import { SERVER_ENV_FIXED } from "./load-test/server-process.js";
import type { StepOptions, StepRun } from "./load-test/step.js";
import type { AffinityResult, MachineInfo, StepStats } from "./load-test/types.js";

const REPO = path.resolve("/repo");
const RUNS_DIR = path.resolve(REPO, "docs", "capacity-runs");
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
const MACHINE: MachineInfo = {
  cpuModel: "Test CPU",
  logicalCores: 16,
  os: "Windows_NT 10.0.26300 x64",
  nodeVersion: "v24.24.0",
  totalMemoryMiB: 15629,
  cpuLoadBeforePercent: 12.5,
};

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

interface FakeIo extends LoadTestIo {
  readonly files: Map<string, string>;
  readonly writes: string[];
  readonly steps: StepOptions[];
  readonly err: string[];
}

function fakeIo(capacity = 106): FakeIo {
  const files = new Map<string, string>();
  const writes: string[] = [];
  const steps: StepOptions[] = [];
  const err: string[] = [];
  let clock = 5000;
  const notFound = (file: string): Error => Object.assign(new Error(`ENOENT: no such file, open '${file}'`), { code: "ENOENT" });
  return {
    files,
    writes,
    steps,
    err,
    stdout: () => {},
    stderr: (text) => {
      err.push(text);
    },
    repoRoot: REPO,
    now: () => clock,
    wallNow: () => new Date("2026-12-25T10:15:30.000Z"),
    readBytes: (file) => (path.resolve(file) === FIXTURE ? Promise.resolve(FIXTURE_BYTES) : Promise.reject(notFound(file))),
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
    runStep: (options: StepOptions): Promise<StepRun> => {
      const index = steps.length;
      steps.push(options);
      clock += 40000;
      return Promise.resolve({
        stats: statsFor(options.calls, options.calls <= capacity),
        serverPid: 30000 + index,
        affinity: LIMITED,
      });
    },
    readMachine: () => Promise.resolve(MACHINE),
  };
}

function runFile(io: FakeIo, name: string): LoadTestRun {
  const text = io.files.get(path.resolve(RUNS_DIR, `${name}.json`));
  expect(text, `run file ${name}.json`).toBeDefined();
  return parseLoadTestRun(JSON.parse(text ?? "null"));
}

describe("load test options --vad-workers and --cpus", () => {
  it("gives the VAD workers and the processor list to each step, and writes config.vadWorkers", async () => {
    const io = fakeIo();
    expect(await runLoadTestCli(["--name=run-1", "--vad-workers=2", "--cpus=4,0,2"], io)).toBe(0);
    expect(io.steps.length).toBeGreaterThanOrEqual(1);
    for (const step of io.steps) {
      expect(step.vadWorkers).toBe(2);
      expect(step.cpuIndexes).toEqual([0, 2, 4]);
      expect(step.cpuIndex).toBe(0);
      expect(step.affinity).toBe("one-core");
    }
    const run = runFile(io, "run-1");
    expect(run.config.vadWorkers).toBe(2);
    expect(run.config.serverEnv).toEqual(SERVER_ENV_FIXED);
    expect(run.command).toContain("--vad-workers=2");
    expect(run.command).toContain("--cpus=4,0,2");
  });

  it("uses 0 workers and the one processor of --cpu by default", async () => {
    const io = fakeIo();
    expect(await runLoadTestCli(["--name=run-1", "--max=16"], io)).toBe(0);
    expect(io.steps.length).toBeGreaterThanOrEqual(1);
    for (const step of io.steps) {
      expect(step.vadWorkers).toBe(0);
      expect(step.cpuIndexes).toEqual([0]);
      expect(step.cpuIndex).toBe(0);
    }
    expect(runFile(io, "run-1").config.vadWorkers).toBe(0);

    const other = fakeIo();
    expect(await runLoadTestCli(["--name=run-2", "--max=16", "--cpu=3"], other)).toBe(0);
    for (const step of other.steps) {
      expect(step.vadWorkers).toBe(0);
      expect(step.cpuIndexes).toEqual([3]);
      expect(step.cpuIndex).toBe(3);
    }
  });

  it("reads a --cpus value with no comma as the number of logical processors from 0", async () => {
    // Decision of the verifier for the must eval E6: "--cpus=2" limits the server to 2 logical processors (0 and 1).
    // A value with a comma is a list of processor indexes, as in the other tests of this file.
    const io = fakeIo();
    expect(await runLoadTestCli(["--name=run-1", "--vad-workers=1", "--cpus=2", "--max=16"], io)).toBe(0);
    expect(io.steps.length).toBeGreaterThanOrEqual(1);
    for (const step of io.steps) {
      expect(step.vadWorkers).toBe(1);
      expect(step.cpuIndexes).toEqual([0, 1]);
      expect(step.cpuIndex).toBe(0);
    }
    const run = runFile(io, "run-1");
    expect(run.config.vadWorkers).toBe(1);
    expect(run.command).toContain("--cpus=2");

    const one = fakeIo();
    expect(await runLoadTestCli(["--name=run-2", "--cpus=1", "--max=16"], one)).toBe(0);
    for (const step of one.steps) expect(step.cpuIndexes).toEqual([0]);
  });

  it("names --vad-workers and --cpus in the usage", async () => {
    expect(LOAD_TEST_USAGE).toContain("--vad-workers");
    expect(LOAD_TEST_USAGE).toContain("--cpus");
    const lines = LOAD_TEST_USAGE.split("\n");
    expect(lines.filter((line) => line.startsWith("  --vad-workers="))).toHaveLength(1);
    expect(lines.filter((line) => line.startsWith("  --cpus="))).toHaveLength(1);
    const io = fakeIo();
    expect(await runLoadTestCli(["--help"], io)).toBe(0);
    expect(io.steps).toEqual([]);
  });

  const usageErrors: readonly (readonly [string, readonly string[]])[] = [
    ["--vad-workers=17", ["--vad-workers=17"]],
    ["--vad-workers=-1", ["--vad-workers=-1"]],
    ["--vad-workers=abc", ["--vad-workers=abc"]],
    ["--cpus=0,0", ["--cpus=0,0"]],
    ["--cpus=31", ["--cpus=31"]],
    ["--cpus=0,x", ["--cpus=0,x"]],
    ["--cpus with --cpu", ["--cpus=0,2", "--cpu=1"]],
    ["--cpus with --affinity=none", ["--cpus=0,2", "--affinity=none"]],
  ];
  for (const [label, argv] of usageErrors) {
    it(`exits with code 2 and starts no step for ${label}`, async () => {
      const io = fakeIo();
      expect(await runLoadTestCli(["--name=run-1", ...argv], io)).toBe(2);
      expect(io.steps).toEqual([]);
      expect(io.writes).toEqual([]);
      expect(io.err.join("\n").trim().length).toBeGreaterThan(0);
    });
  }
});
