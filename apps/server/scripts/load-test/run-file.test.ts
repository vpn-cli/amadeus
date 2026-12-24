// Locked test of subtask S2 (run 20261224-0930-loadtest). The verifier wrote it before the code.
import { describe, expect, it } from "vitest";
import { DEFAULT_STEP_PLAN } from "./plan.js";
import { PASS_RULE, type RuleFailureCode } from "./rule.js";
import {
  LoadTestInputError,
  type LoadTestRun,
  type LoadTestStep,
  RUN_NAME_PATTERN,
  buildRunResult,
  defaultRunName,
  parseLoadTestRun,
  serializeLoadTestRun,
} from "./run-file.js";
import type { StepStats } from "./types.js";

const STATS: StepStats = {
  calls: 8,
  callsReady: 8,
  callsOpenAtEnd: 8,
  callsWithTurn: 8,
  errorEvents: 0,
  audioDefects: 0,
  serverExited: false,
  windowAborted: false,
  turns: 72,
  turnsOk: 72,
  responseMs: { n: 72, p50: 706.6, p95: 724, p99: 734.8, max: 745.6 },
  totalMs: { n: 72, p50: 701.6, p95: 719, p99: 729.8, max: 740.6 },
  vadEndMs: { n: 72, p50: 580, p95: 591.6, p99: 602.4, max: 613.2 },
  sendLatenessMs: { n: 12000, p50: 0.1, p95: 0.1, p99: 0.2, max: 0.5 },
  lagMs: { n: 1119, p50: 5.8, p95: 13.8, p99: 17.3, max: 34.6 },
  rssMaxMiB: 173.6,
  heapUsedMaxMiB: 43.2,
  memorySamples: 30,
  cpuPercent: 12.2,
  eventLoopUtilization: 0.102,
  windowMs: 30000,
};

function step(calls: number, passed: boolean, codes: readonly RuleFailureCode[] = passed ? [] : ["lag_p99"]): LoadTestStep {
  return {
    calls,
    serverPid: 1000 + calls,
    passed,
    failures: codes.map((code) => ({ code, message: `failed: ${code}` })),
    stats: { ...STATS, calls },
  };
}

function sampleRun(): LoadTestRun {
  const steps = [step(8, true), step(16, false)];
  return {
    version: 1,
    name: "run-1",
    startedAt: "2026-12-24T10:15:30.000Z",
    durationMs: 81234,
    command: "pnpm load-test --name=run-1 --max=16",
    note: "Line one of the note.\nLine two of the note.",
    machine: {
      cpuModel: "Test CPU 8-Core Processor",
      logicalCores: 16,
      os: "Windows_NT 10.0.26300 x64",
      nodeVersion: "v24.24.0",
      totalMemoryMiB: 15629,
      cpuLoadBeforePercent: 37.5,
    },
    affinity: {
      requested: "one-core",
      limited: true,
      method: "windows-processor-affinity",
      cpuIndex: 0,
      detail: "The read-back of the processor affinity was 1.",
    },
    config: {
      fixture: "fixtures/audio/speech-normal.wav",
      fixtureMs: 13300,
      windowMs: 30000,
      rampMs: 2000,
      settleMs: 3000,
      timeLimitMs: 840000,
      plan: { start: 8, factor: 2, max: 16, resolution: 1 },
      serverEnv: { VOICE_ADAPTERS: "fake", VAD_PROVIDER: "silero", VOICE_MODE: "agent" },
    },
    rule: PASS_RULE,
    steps,
    result: { maxPassingCalls: 8, firstFailingCalls: 16, stopReason: "resolved", generatorLimited: false },
  };
}

function inputErrorOf(action: () => unknown): LoadTestInputError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(LoadTestInputError);
    return error as LoadTestInputError;
  }
  throw new Error("no error was thrown");
}

describe("serializeLoadTestRun and parseLoadTestRun", () => {
  it("gives the same run after a round trip", () => {
    const run = sampleRun();
    const text = serializeLoadTestRun(run);
    expect(parseLoadTestRun(JSON.parse(text))).toEqual(run);
  });

  it("writes JSON with 2 spaces and a last line feed", () => {
    const run = sampleRun();
    const text = serializeLoadTestRun(run);
    expect(text).toBe(`${JSON.stringify(run, null, 2)}\n`);
    expect(text.endsWith("}\n")).toBe(true);
    expect(text).toContain('\n  "version": 1,');
  });

  it("rejects version 2", () => {
    const raw = JSON.parse(serializeLoadTestRun(sampleRun())) as Record<string, unknown>;
    raw.version = 2;
    const error = inputErrorOf(() => parseLoadTestRun(raw, "bad.json"));
    expect(error.details.length).toBeGreaterThan(0);
  });

  it("rejects a step with no stats and names the path", () => {
    const raw = JSON.parse(serializeLoadTestRun(sampleRun())) as { steps: Record<string, unknown>[] };
    const first = raw.steps[0];
    if (first === undefined) throw new Error("no step");
    delete first.stats;
    const error = inputErrorOf(() => parseLoadTestRun(raw, "bad.json"));
    expect(error.details.length).toBeGreaterThan(0);
    const all = error.details.join("\n");
    expect(all).toContain("steps");
    expect(all).toContain("stats");
  });

  it("rejects a value that is not an object", () => {
    inputErrorOf(() => parseLoadTestRun(null));
    inputErrorOf(() => parseLoadTestRun("text"));
  });
});

describe("run names", () => {
  it("makes the default name from the UTC time", () => {
    expect(defaultRunName(new Date("2026-12-24T10:15:30.000Z"))).toBe("load-test-20261224-101530");
  });

  it("accepts and rejects names", () => {
    expect(RUN_NAME_PATTERN.test("run-1")).toBe(true);
    expect(RUN_NAME_PATTERN.test("load-test-20261224-101530")).toBe(true);
    for (const bad of ["", "Run 1", "../x", "a.json"]) expect(RUN_NAME_PATTERN.test(bad), bad).toBe(false);
  });
});

describe("buildRunResult", () => {
  it("gives the resolved result of a full search", () => {
    const steps = [8, 16, 32, 64, 128, 96, 112, 104, 108, 106, 107].map((calls) => step(calls, calls <= 106));
    expect(buildRunResult(DEFAULT_STEP_PLAN, steps)).toEqual({
      maxPassingCalls: 106,
      firstFailingCalls: 107,
      stopReason: "resolved",
      generatorLimited: false,
    });
  });

  it("gives max_reached when each step to 512 passes", () => {
    const steps = [8, 16, 32, 64, 128, 256, 512].map((calls) => step(calls, true));
    expect(buildRunResult(DEFAULT_STEP_PLAN, steps)).toEqual({
      maxPassingCalls: 512,
      firstFailingCalls: null,
      stopReason: "max_reached",
      generatorLimited: false,
    });
  });

  it("gives time_limit when the search is not complete", () => {
    const result = buildRunResult(DEFAULT_STEP_PLAN, [step(8, true), step(16, true)]);
    expect(result.stopReason).toBe("time_limit");
    expect(result.maxPassingCalls).toBe(16);
    expect(result.firstFailingCalls).toBeNull();
  });

  it("marks a result that only the load generator limited", () => {
    const steps = [step(8, true), step(16, false, ["generator_late"]), step(12, true), step(14, true), step(15, true)];
    expect(buildRunResult(DEFAULT_STEP_PLAN, steps)).toEqual({
      maxPassingCalls: 15,
      firstFailingCalls: 16,
      stopReason: "resolved",
      generatorLimited: true,
    });
  });

  it("does not mark the generator if a different rule also failed", () => {
    const steps = [step(8, true), step(16, false, ["lag_p99", "generator_late"]), step(12, true), step(14, true), step(15, true)];
    expect(buildRunResult(DEFAULT_STEP_PLAN, steps).generatorLimited).toBe(false);
  });
});
