// Locked test of subtask S4 (run 20261224-0930-loadtest). The verifier wrote it before the code.
// The probe gets a manual clock and manual timers through its deps: the test uses no real time.
import { describe, expect, it } from "vitest";
import {
  PROBE_LAG_INTERVAL_MS,
  PROBE_REPORT_INTERVAL_MS,
  type ProbeDeps,
  type ProbeMessage,
  isProbeMessage,
  startProbe,
  summarizeProbeWindow,
  timerLagMs,
} from "./probe.js";

interface ManualTimer {
  readonly callback: () => void;
  readonly delayMs: number;
  live: boolean;
}

function manualDeps(): { deps: ProbeDeps; timers: ManualTimer[]; setNow: (ms: number) => void; fire: (delayMs: number) => void } {
  let now = 0;
  const timers: ManualTimer[] = [];
  const deps: ProbeDeps = {
    now: () => now,
    setTimer: (callback, delayMs) => {
      const timer: ManualTimer = { callback, delayMs, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
    memory: () => ({ rss: 104857600, heapUsed: 52428800 }),
    cpuMicros: () => 500000,
    elu: () => ({ active: 100, idle: 900 }),
  };
  const fire = (delayMs: number): void => {
    const live = timers.filter((timer) => timer.live && timer.delayMs === delayMs);
    expect(live, `live timers of ${delayMs} ms`).toHaveLength(1);
    const timer = live[0];
    if (timer === undefined) return;
    timer.live = false;
    timer.callback();
  };
  return { deps, timers, setNow: (ms) => (now = ms), fire };
}

const MESSAGE: ProbeMessage = {
  type: "load_test_probe",
  monoMs: 1000,
  lagMs: [1, 2],
  rssBytes: 104857600,
  heapUsedBytes: 52428800,
  cpuMicros: 500000,
  eluActiveMs: 100,
  eluIdleMs: 900,
};

describe("constants and timerLagMs", () => {
  it("has the intervals of the interface", () => {
    expect(PROBE_LAG_INTERVAL_MS).toBe(20);
    expect(PROBE_REPORT_INTERVAL_MS).toBe(1000);
  });

  it("gives the lateness of a timer, and 0 for an early timer", () => {
    expect(timerLagMs(100, 103.5)).toBe(3.5);
    expect(timerLagMs(100, 99)).toBe(0);
  });
});

describe("isProbeMessage", () => {
  it("accepts a correct message", () => {
    expect(isProbeMessage(MESSAGE)).toBe(true);
    expect(isProbeMessage({ ...MESSAGE, lagMs: [] })).toBe(true);
  });

  it("rejects other values", () => {
    expect(isProbeMessage(null)).toBe(false);
    expect(isProbeMessage({ type: "x" })).toBe(false);
    expect(isProbeMessage({ ...MESSAGE, lagMs: [1, "2"] })).toBe(false);
    expect(isProbeMessage({ ...MESSAGE, type: "other" })).toBe(false);
  });
});

describe("startProbe", () => {
  it("records the lag of each timer call and reports each second", () => {
    const { deps, timers, setNow, fire } = manualDeps();
    const sent: ProbeMessage[] = [];
    const stop = startProbe((message) => sent.push(message), deps);
    expect(timers.filter((timer) => timer.live).map((timer) => timer.delayMs).sort((a, b) => a - b)).toEqual([20, 1000]);

    setNow(23);
    fire(20);
    setNow(43);
    fire(20);
    expect(sent).toEqual([]);

    setNow(1000);
    fire(1000);
    expect(sent).toEqual([
      {
        type: "load_test_probe",
        monoMs: 1000,
        lagMs: [3, 0],
        rssBytes: 104857600,
        heapUsedBytes: 52428800,
        cpuMicros: 500000,
        eluActiveMs: 100,
        eluIdleMs: 900,
      },
    ]);
    for (const message of sent) expect(isProbeMessage(message)).toBe(true);

    setNow(2000);
    fire(1000);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.lagMs).toEqual([]);
    expect(sent[1]?.monoMs).toBe(2000);

    stop();
    expect(timers.filter((timer) => timer.live)).toEqual([]);
  });
});

describe("summarizeProbeWindow", () => {
  const messages: ProbeMessage[] = [
    { type: "load_test_probe", monoMs: 1000, lagMs: [1, 2], rssBytes: 104857600, heapUsedBytes: 52428800, cpuMicros: 500000, eluActiveMs: 100, eluIdleMs: 900 },
    { type: "load_test_probe", monoMs: 2000, lagMs: [3, 4], rssBytes: 209715200, heapUsedBytes: 62914560, cpuMicros: 1100000, eluActiveMs: 400, eluIdleMs: 1600 },
    { type: "load_test_probe", monoMs: 3000, lagMs: [5], rssBytes: 157286400, heapUsedBytes: 57671680, cpuMicros: 1700000, eluActiveMs: 700, eluIdleMs: 2300 },
  ];

  it("joins the lag samples after the first message and computes CPU and ELU", () => {
    expect(summarizeProbeWindow(messages, { exited: false, aborted: false })).toEqual({
      exited: false,
      aborted: false,
      lagMs: [3, 4, 5],
      rssBytes: [104857600, 209715200, 157286400],
      heapUsedBytes: [52428800, 62914560, 57671680],
      cpuPercent: 60,
      eventLoopUtilization: 0.3,
    });
  });

  it("gives null CPU and ELU for one message", () => {
    const first = messages[0];
    if (first === undefined) throw new Error("no message");
    expect(summarizeProbeWindow([first], { exited: false, aborted: false })).toEqual({
      exited: false,
      aborted: false,
      lagMs: [],
      rssBytes: [104857600],
      heapUsedBytes: [52428800],
      cpuPercent: null,
      eventLoopUtilization: null,
    });
  });

  it("gives empty lists for no message and copies the flags", () => {
    expect(summarizeProbeWindow([], { exited: true, aborted: true })).toEqual({
      exited: true,
      aborted: true,
      lagMs: [],
      rssBytes: [],
      heapUsedBytes: [],
      cpuPercent: null,
      eventLoopUtilization: null,
    });
    expect(summarizeProbeWindow(messages, { exited: true, aborted: false }).exited).toBe(true);
    expect(summarizeProbeWindow(messages, { exited: false, aborted: true }).aborted).toBe(true);
  });
});
