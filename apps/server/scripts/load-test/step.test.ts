// Locked test of subtask S5 (run 20261224-0930-loadtest). The verifier wrote it before the code.
// The deps are fakes: the test starts no process and no socket.
import { describe, expect, it } from "vitest";
import type { ProbeMessage } from "./probe.js";
import { PASS_RULE } from "./rule.js";
import type { LoadServer, StartLoadServerOptions } from "./server-process.js";
import { type ProbeLog, REAL_STEP_DEPS, RAMP_MS, SETTLE_MS, STOP_WAIT_MS, type StepDeps, type StepOptions, runStep } from "./step.js";
import type { AffinityResult, StepStats } from "./types.js";

const AFFINITY: AffinityResult = {
  requested: "one-core",
  limited: true,
  method: "windows-processor-affinity",
  cpuIndex: 3,
  detail: "The read-back of the processor affinity was 8.",
};

const STATS: StepStats = {
  calls: 2,
  callsReady: 2,
  callsOpenAtEnd: 2,
  callsWithTurn: 2,
  errorEvents: 0,
  audioDefects: 0,
  serverExited: false,
  windowAborted: false,
  turns: 4,
  turnsOk: 4,
  responseMs: { n: 4, p50: 708, p95: 720, p99: 720, max: 720 },
  totalMs: { n: 4, p50: 700, p95: 710, p99: 710, max: 710 },
  vadEndMs: { n: 4, p50: 580, p95: 581, p99: 581, max: 581 },
  sendLatenessMs: { n: 3000, p50: 0.1, p95: 0.2, p99: 0.3, max: 1 },
  lagMs: { n: 1500, p50: 2, p95: 10, p99: 15, max: 20 },
  rssMaxMiB: 170,
  heapUsedMaxMiB: 50,
  memorySamples: 30,
  cpuPercent: 10,
  eventLoopUtilization: 0.1,
  windowMs: 30000,
};

const OPTIONS: StepOptions = {
  calls: 2,
  fixture: { frames: [new Uint8Array(640)], durationMs: 20 },
  windowMs: 30000,
  affinity: "one-core",
  cpuIndex: 3,
  rule: PASS_RULE,
};

const PROBE: ProbeMessage = {
  type: "load_test_probe",
  monoMs: 1000,
  lagMs: [1],
  rssBytes: 1,
  heapUsedBytes: 1,
  cpuMicros: 1,
  eluActiveMs: 1,
  eluIdleMs: 1,
};

interface Fake {
  readonly deps: StepDeps;
  readonly started: StartLoadServerOptions[];
  readonly driven: { server: LoadServer; options: StepOptions; probes: ProbeLog }[];
  stops: number;
}

function fake(drive: () => Promise<StepStats>): Fake {
  const state: Fake = {
    started: [],
    driven: [],
    stops: 0,
    deps: {
      startServer: (options) => {
        state.started.push(options);
        options.onProbe(PROBE);
        const server: LoadServer = {
          pid: 4242,
          port: 50123,
          affinity: AFFINITY,
          hasExited: () => false,
          logTail: () => [],
          stop: () => {
            state.stops += 1;
            return Promise.resolve();
          },
        };
        return Promise.resolve(server);
      },
      driveCalls: (server, options, probes) => {
        state.driven.push({ server, options, probes });
        return drive();
      },
    },
  };
  return state;
}

describe("step constants", () => {
  it("has the values of the interface", () => {
    expect(RAMP_MS).toBe(2000);
    expect(SETTLE_MS).toBe(3000);
    expect(STOP_WAIT_MS).toBe(3000);
    expect(typeof REAL_STEP_DEPS.startServer).toBe("function");
    expect(typeof REAL_STEP_DEPS.driveCalls).toBe("function");
  });
});

describe("runStep", () => {
  it("gives the stats, the pid and the affinity, and stops the server one time", async () => {
    const state = fake(() => Promise.resolve(STATS));
    const run = await runStep(OPTIONS, state.deps);
    expect(run).toEqual({ stats: STATS, serverPid: 4242, affinity: AFFINITY });
    expect(state.stops).toBe(1);
    expect(state.started).toHaveLength(1);
    expect(state.started[0]?.affinity).toBe("one-core");
    expect(state.started[0]?.cpuIndex).toBe(3);
    expect(state.driven).toHaveLength(1);
    expect(state.driven[0]?.server.pid).toBe(4242);
    expect(state.driven[0]?.options).toEqual(OPTIONS);
  });

  it("adds each probe message to the probe log", async () => {
    const state = fake(() => Promise.resolve(STATS));
    await runStep(OPTIONS, state.deps);
    const entries = state.driven[0]?.probes.entries ?? [];
    expect(entries).toHaveLength(1);
    expect(entries[0]?.message).toEqual(PROBE);
    expect(typeof entries[0]?.receivedAtMs).toBe("number");
  });

  it("passes the affinity none to the server", async () => {
    const state = fake(() => Promise.resolve(STATS));
    await runStep({ ...OPTIONS, affinity: "none", cpuIndex: 0 }, state.deps);
    expect(state.started[0]?.affinity).toBe("none");
    expect(state.started[0]?.cpuIndex).toBe(0);
  });

  it("stops the server one time and rejects with the same error if driveCalls rejects", async () => {
    const failure = new Error("drive failed");
    const state = fake(() => Promise.reject(failure));
    await expect(runStep(OPTIONS, state.deps)).rejects.toBe(failure);
    expect(state.stops).toBe(1);
  });
});
