// Locked test of subtask S1 (run 20261224-0930-loadtest). The verifier wrote it before the code.
import { describe, expect, it } from "vitest";
import {
  NOMINAL_RESPONSE_MS,
  PASS_RULE,
  type PassRule,
  RULE_FAILURE_CODES,
  type RuleFailureCode,
  buildStepStats,
  describeRule,
  evaluateStep,
} from "./rule.js";
import type { CallWindowData, ServerWindowData, StepStats, Summary } from "./types.js";

function summary(p50: number | null, p95: number | null, p99: number | null, n = 10): Summary {
  return { n, p50, p95, p99, max: p99 };
}

/** The StepStats of the acceptance criteria: each value is at its limit, so the step passes. */
const BASE: StepStats = {
  calls: 4,
  callsReady: 4,
  callsOpenAtEnd: 4,
  callsWithTurn: 4,
  errorEvents: 0,
  audioDefects: 0,
  serverExited: false,
  windowAborted: false,
  turns: 16,
  turnsOk: 16,
  responseMs: summary(700, 900, 905, 16),
  totalMs: summary(690, 700, 710, 16),
  vadEndMs: summary(576, 580, 590, 16),
  sendLatenessMs: summary(0.1, 5, 10, 6000),
  lagMs: summary(2, 30, 50, 1500),
  rssMaxMiB: 180,
  heapUsedMaxMiB: 60,
  memorySamples: 30,
  cpuPercent: 40,
  eventLoopUtilization: 0.4,
  windowMs: 30000,
};

function codesOf(stats: StepStats, rule?: PassRule): RuleFailureCode[] {
  const verdict = rule === undefined ? evaluateStep(stats) : evaluateStep(stats, rule);
  expect(verdict.passed).toBe(verdict.failures.length === 0);
  return verdict.failures.map((failure) => failure.code);
}

function words(sentence: string): number {
  return sentence.split(/\s+/).filter((word) => /[A-Za-z0-9]/.test(word)).length;
}

describe("PASS_RULE", () => {
  it("has the values that were set before the first measurement", () => {
    expect(PASS_RULE).toEqual({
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
    expect(Object.isFrozen(PASS_RULE)).toBe(true);
  });

  it("has the nominal response time 696 ms", () => {
    expect(NOMINAL_RESPONSE_MS).toBe(696);
  });

  it("has the 11 failure codes in sequence", () => {
    expect([...RULE_FAILURE_CODES]).toEqual([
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
    ]);
  });
});

describe("evaluateStep", () => {
  it("passes a step with each value equal to its limit", () => {
    const verdict = evaluateStep(BASE);
    expect(verdict.passed).toBe(true);
    expect(verdict.failures).toEqual([]);
  });

  const cases: readonly (readonly [string, StepStats, RuleFailureCode])[] = [
    ["callsReady 3", { ...BASE, callsReady: 3 }, "calls_not_ready"],
    ["serverExited true", { ...BASE, serverExited: true }, "server_exited"],
    ["windowAborted true", { ...BASE, windowAborted: true }, "window_aborted"],
    ["callsOpenAtEnd 3", { ...BASE, callsOpenAtEnd: 3 }, "calls_closed"],
    ["errorEvents 1", { ...BASE, errorEvents: 1 }, "error_events"],
    ["audioDefects 1", { ...BASE, audioDefects: 1 }, "audio_defects"],
    ["callsWithTurn 3", { ...BASE, callsWithTurn: 3 }, "calls_without_turn"],
    ["turnsOk 15", { ...BASE, turnsOk: 15 }, "turns_not_ok"],
    ["responseMs.p95 900.1", { ...BASE, responseMs: { ...BASE.responseMs, p95: 900.1 } }, "response_p95"],
    ["responseMs.p95 null", { ...BASE, responseMs: { ...BASE.responseMs, p95: null } }, "response_p95"],
    ["lagMs.p99 50.1", { ...BASE, lagMs: { ...BASE.lagMs, p99: 50.1 } }, "lag_p99"],
    ["lagMs.p99 null", { ...BASE, lagMs: { ...BASE.lagMs, p99: null } }, "lag_p99"],
    ["sendLatenessMs.p99 10.1", { ...BASE, sendLatenessMs: { ...BASE.sendLatenessMs, p99: 10.1 } }, "generator_late"],
    ["sendLatenessMs.p99 null", { ...BASE, sendLatenessMs: { ...BASE.sendLatenessMs, p99: null } }, "generator_late"],
  ];
  for (const [label, stats, code] of cases) {
    it(`${label} gives only the failure code ${code}`, () => {
      const verdict = evaluateStep(stats);
      expect(verdict.passed).toBe(false);
      expect(verdict.failures.map((failure) => failure.code)).toEqual([code]);
      for (const failure of verdict.failures) expect(failure.message.length).toBeGreaterThan(0);
    });
  }

  it("gives 2 failures in the sequence of RULE_FAILURE_CODES", () => {
    expect(codesOf({ ...BASE, lagMs: { ...BASE.lagMs, p99: 60 }, errorEvents: 1 })).toEqual(["error_events", "lag_p99"]);
  });

  it("uses the rule of its second argument", () => {
    expect(codesOf(BASE, { ...PASS_RULE, responseP95MaxMs: 800 })).toEqual(["response_p95"]);
  });
});

describe("describeRule", () => {
  it("gives 11 sentences with the limit values of PASS_RULE", () => {
    const lines = describeRule();
    expect(lines).toHaveLength(11);
    expect(lines[0]).toContain("5000 ms");
    expect(lines[2]).toContain("5000 ms");
    expect(lines[2]).toContain("1000 ms");
    expect(lines[3]).toContain("262144");
    expect(lines[8]).toContain("900 ms");
    expect(lines[9]).toContain("50 ms");
    expect(lines[10]).toContain("10 ms");
  });

  it("gives sentences of 25 words or fewer with no apostrophe", () => {
    for (const line of describeRule()) {
      expect(words(line), line).toBeLessThanOrEqual(25);
      expect(line, line).not.toMatch(/['\u2019]/);
    }
  });

  it("takes the numbers from the rule object", () => {
    const lines = describeRule({ ...PASS_RULE, readyTimeoutMs: 4321, responseP95MaxMs: 777, lagP99MaxMs: 44, sendLatenessP99MaxMs: 7 });
    expect(lines[0]).toContain("4321 ms");
    expect(lines[8]).toContain("777 ms");
    expect(lines[9]).toContain("44 ms");
    expect(lines[10]).toContain("7 ms");
  });
});

describe("buildStepStats", () => {
  const callA: CallWindowData = {
    ready: true,
    openAtEnd: true,
    errorEvents: 0,
    audioDefects: 0,
    turns: 2,
    turnsOk: 2,
    responseMs: [700, 710],
    totalMs: [699, 709],
    vadEndMs: [580, 581],
    sendLatenessMs: [0.1, 0.2, 0.3],
  };
  const callB: CallWindowData = {
    ready: true,
    openAtEnd: false,
    errorEvents: 1,
    audioDefects: 0,
    turns: 0,
    turnsOk: 0,
    responseMs: [],
    totalMs: [],
    vadEndMs: [],
    sendLatenessMs: [0.4],
  };
  const server: ServerWindowData = {
    exited: false,
    aborted: false,
    lagMs: [1, 2, 3, 4],
    rssBytes: [104857600, 209715200],
    heapUsedBytes: [52428800],
    cpuPercent: 60,
    eventLoopUtilization: 0.3,
  };

  it("joins the data of the calls and of the server", () => {
    const stats = buildStepStats({ calls: [callA, callB], server, windowMs: 30000 });
    expect(stats).toEqual({
      calls: 2,
      callsReady: 2,
      callsOpenAtEnd: 1,
      callsWithTurn: 1,
      errorEvents: 1,
      audioDefects: 0,
      serverExited: false,
      windowAborted: false,
      turns: 2,
      turnsOk: 2,
      responseMs: { n: 2, p50: 700, p95: 710, p99: 710, max: 710 },
      totalMs: { n: 2, p50: 699, p95: 709, p99: 709, max: 709 },
      vadEndMs: { n: 2, p50: 580, p95: 581, p99: 581, max: 581 },
      sendLatenessMs: { n: 4, p50: 0.2, p95: 0.4, p99: 0.4, max: 0.4 },
      lagMs: { n: 4, p50: 2, p95: 4, p99: 4, max: 4 },
      rssMaxMiB: 200,
      heapUsedMaxMiB: 50,
      memorySamples: 2,
      cpuPercent: 60,
      eventLoopUtilization: 0.3,
      windowMs: 30000,
    });
    expect(codesOf(stats)).toEqual(["calls_closed", "error_events", "calls_without_turn"]);
  });

  it("gives null memory values for empty lists and rounds windowMs", () => {
    const stats = buildStepStats({
      calls: [callA],
      server: { ...server, rssBytes: [], heapUsedBytes: [], cpuPercent: null, eventLoopUtilization: null, exited: true, aborted: true },
      windowMs: 30000.4,
    });
    expect(stats.rssMaxMiB).toBeNull();
    expect(stats.heapUsedMaxMiB).toBeNull();
    expect(stats.memorySamples).toBe(0);
    expect(stats.cpuPercent).toBeNull();
    expect(stats.eventLoopUtilization).toBeNull();
    expect(stats.serverExited).toBe(true);
    expect(stats.windowAborted).toBe(true);
    expect(stats.windowMs).toBe(30000);
  });
});
