// Locked test of subtask S4 (run 20261225-1128-vadpool). The verifier wrote it before the code.
// Pure functions and fakes only: the test starts no process, no server and no socket.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PASS_RULE } from "./rule.js";
import {
  LoadTestInputError,
  type LoadTestRun,
  limitedProcessorsOf,
  parseLoadTestRun,
  serializeLoadTestRun,
  vadWorkersOf,
} from "./run-file.js";
import {
  SERVER_ENV_FIXED,
  type LoadServer,
  type StartLoadServerOptions,
  affinityCommands,
  affinityCommandsForList,
  affinityMask,
  buildServerEnv,
  parseAffinityReadbackForList,
} from "./server-process.js";
import { type StepDeps, type StepOptions, runStep } from "./step.js";
import type { AffinityResult, StepStats } from "./types.js";

const RUN_1_FILE = fileURLToPath(new URL("../../../../docs/capacity-runs/run-1.json", import.meta.url));

function runOfPart1(): LoadTestRun {
  return parseLoadTestRun(JSON.parse(readFileSync(RUN_1_FILE, "utf8")), "run-1.json");
}

function rawRunOfPart1(): Record<string, unknown> {
  return JSON.parse(readFileSync(RUN_1_FILE, "utf8")) as Record<string, unknown>;
}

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

const BASE_STEP: StepOptions = {
  calls: 2,
  fixture: { frames: [new Uint8Array(640)], durationMs: 20 },
  windowMs: 30000,
  affinity: "one-core",
  cpuIndex: 0,
  rule: PASS_RULE,
};

const LIMITED_LIST: AffinityResult = {
  requested: "one-core",
  limited: true,
  method: "windows-processor-affinity",
  cpuIndex: 0,
  cpuIndexes: [0, 2, 4],
  detail: "ProcessorAffinity of the process set to the mask 21 (logical processors 0, 2 and 4); read-back 21",
};

describe("server-process: VAD_WORKERS and a list of logical processors", () => {
  it("buildServerEnv sets VAD_WORKERS from the option and not from the parent environment", () => {
    const base = { VAD_WORKERS: "9", SOME_SETTING: "x" };
    const noOption = buildServerEnv(base, 4000, "load.db");
    expect(noOption.VAD_WORKERS).toBe("0");
    expect(noOption.SOME_SETTING).toBe("x");
    expect(noOption.PORT).toBe("4000");
    expect(noOption.DATABASE_PATH).toBe("load.db");
    for (const [name, value] of Object.entries(SERVER_ENV_FIXED)) expect(noOption[name], name).toBe(value);

    expect(buildServerEnv(base, 4000, "load.db", 2).VAD_WORKERS).toBe("2");
    expect(buildServerEnv({}, 4000, "load.db", 0).VAD_WORKERS).toBe("0");

    expect(Object.keys(SERVER_ENV_FIXED)).toHaveLength(18);
    expect(Object.keys(SERVER_ENV_FIXED)).not.toContain("VAD_WORKERS");
  });

  it("affinityMask gives the sum of the powers of 2", () => {
    expect(affinityMask([0, 2, 4])).toBe(21);
    expect(affinityMask([4, 0, 2])).toBe(21);
    expect(affinityMask([0])).toBe(1);
    expect(affinityMask([0, 1])).toBe(3);
    expect(affinityMask([3])).toBe(8);
    expect(affinityMask([30])).toBe(2 ** 30);
  });

  it("affinityCommandsForList gives the mask on win32 and the list on linux", () => {
    expect(affinityCommandsForList("win32", 1234, [0, 2, 4])).toEqual([
      {
        file: "powershell.exe",
        args: [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$p = Get-Process -Id 1234; $p.ProcessorAffinity = [IntPtr]21; (Get-Process -Id 1234).ProcessorAffinity.ToInt64()",
        ],
      },
    ]);
    expect(affinityCommandsForList("linux", 1234, [0, 2, 4])).toEqual([
      { file: "taskset", args: ["-a", "-cp", "0,2,4", "1234"] },
      { file: "taskset", args: ["-cp", "1234"] },
    ]);
    // The list of the command is sorted.
    expect(affinityCommandsForList("linux", 1234, [4, 0, 2])).toEqual(affinityCommandsForList("linux", 1234, [0, 2, 4]));
    expect(affinityCommandsForList("darwin", 1234, [0, 2, 4])).toBeNull();
    for (const platform of ["win32", "linux", "darwin"] as const) {
      for (const index of [0, 2, 5, 30]) {
        expect(affinityCommandsForList(platform, 1234, [index]), `${platform} [${index}]`).toEqual(
          affinityCommands(platform, 1234, index),
        );
      }
    }
  });

  it("parseAffinityReadbackForList reads the mask and the list with ranges", () => {
    expect(parseAffinityReadbackForList("win32", "21\r\n", [0, 2, 4])).toBe(true);
    expect(parseAffinityReadbackForList("win32", "1", [0, 2])).toBe(false);
    expect(parseAffinityReadbackForList("win32", "5\n", [2, 0])).toBe(true);
    expect(parseAffinityReadbackForList("linux", "pid 1234's current affinity list: 0,2,4\n", [0, 2, 4])).toBe(true);
    expect(parseAffinityReadbackForList("linux", "pid 1234's current affinity list: 0-2\n", [0, 1, 2])).toBe(true);
    expect(parseAffinityReadbackForList("linux", "pid 1234's current affinity list: 0-15\n", [0, 2])).toBe(false);
    expect(parseAffinityReadbackForList("linux", "pid 1234's current affinity list: 0-2,4\n", [4, 0, 1, 2])).toBe(true);
    expect(parseAffinityReadbackForList("linux", "pid 1234's current affinity list: 0,2\n", [0, 2, 4])).toBe(false);
    expect(parseAffinityReadbackForList("darwin", "21", [0, 2, 4])).toBe(false);
  });

  it("throws a RangeError for a list that is not valid", () => {
    // The RangeError rules apply to affinityCommandsForList and parseAffinityReadbackForList.
    const badLists: readonly (readonly number[])[] = [[], [31], [-1], [1.5], [0, 2, 2]];
    for (const list of badLists) {
      expect(() => affinityCommandsForList("win32", 1234, list), `commands [${list.join(",")}]`).toThrow(RangeError);
      expect(() => affinityCommandsForList("linux", 1234, list), `commands [${list.join(",")}]`).toThrow(RangeError);
      expect(() => parseAffinityReadbackForList("win32", "21", list), `readback [${list.join(",")}]`).toThrow(RangeError);
      expect(() => parseAffinityReadbackForList("linux", "current affinity list: 0", list), `readback [${list.join(",")}]`).toThrow(
        RangeError,
      );
    }
    for (const pid of [0, -5, 1.5]) {
      expect(() => affinityCommandsForList("win32", pid, [0, 2]), `pid ${pid}`).toThrow(RangeError);
    }
  });
});

describe("step and run file: VAD workers and a list of logical processors", () => {
  it("runStep gives vadWorkers and cpuIndexes to the server start", async () => {
    const started: StartLoadServerOptions[] = [];
    const server: LoadServer = {
      pid: 4242,
      port: 50123,
      affinity: LIMITED_LIST,
      hasExited: () => false,
      logTail: () => [],
      stop: async () => {},
    };
    const deps: StepDeps = {
      startServer: async (options) => {
        started.push(options);
        return server;
      },
      driveCalls: async () => STATS,
    };

    const run = await runStep({ ...BASE_STEP, vadWorkers: 2, cpuIndexes: [0, 2, 4] }, deps);
    expect(run.affinity).toEqual(LIMITED_LIST);
    expect(started[0]).toMatchObject({ affinity: "one-core", cpuIndex: 0, vadWorkers: 2, cpuIndexes: [0, 2, 4] });

    await runStep(BASE_STEP, deps);
    expect(started[1]).toMatchObject({ affinity: "one-core", cpuIndex: 0 });
    expect(started[1]?.vadWorkers).toBeUndefined();
    expect(started[1]?.cpuIndexes).toBeUndefined();
  });

  it("a run file with affinity.cpuIndexes and config.vadWorkers gives the same run after a round trip", () => {
    const base = runOfPart1();
    const run: LoadTestRun = {
      ...base,
      name: "part2-w2-p3-run-9",
      command: "pnpm load-test --name=part2-w2-p3-run-9 --vad-workers=2 --cpus=0,2,4",
      affinity: LIMITED_LIST,
      config: { ...base.config, vadWorkers: 2 },
    };
    const again = parseLoadTestRun(JSON.parse(serializeLoadTestRun(run)), "round trip");
    expect(again).toEqual(run);
    expect(again.version).toBe(1);
    expect(vadWorkersOf(again)).toBe(2);
    expect(limitedProcessorsOf(again)).toEqual([0, 2, 4]);

    // limitedProcessorsOf gives the sorted list.
    const unsorted: LoadTestRun = { ...run, affinity: { ...LIMITED_LIST, cpuIndexes: [4, 0, 2] } };
    expect(limitedProcessorsOf(parseLoadTestRun(JSON.parse(serializeLoadTestRun(unsorted)), "unsorted"))).toEqual([0, 2, 4]);
  });

  it("vadWorkersOf and limitedProcessorsOf read a run file of part 1", () => {
    const run = runOfPart1();
    expect(run.config.vadWorkers).toBeUndefined();
    expect(run.affinity.cpuIndexes).toBeUndefined();
    expect(vadWorkersOf(run)).toBe(0);
    expect(limitedProcessorsOf(run)).toEqual([0]);
  });

  it("limitedProcessorsOf gives null for a run with no core limit", () => {
    const base = runOfPart1();
    const none: LoadTestRun = {
      ...base,
      affinity: { requested: "none", limited: false, method: "none", cpuIndex: null, detail: "not requested" },
    };
    expect(limitedProcessorsOf(none)).toBeNull();
    const notLimited: LoadTestRun = { ...base, affinity: { ...LIMITED_LIST, limited: false } };
    expect(limitedProcessorsOf(notLimited)).toBeNull();
    const noIndex: LoadTestRun = {
      ...base,
      affinity: { requested: "one-core", limited: true, method: "none", cpuIndex: null, detail: "no index" },
    };
    expect(limitedProcessorsOf(noIndex)).toBeNull();
  });

  it("rejects a run file with an unknown key", () => {
    const raw = rawRunOfPart1();
    const config = raw.config as Record<string, unknown>;
    const affinity = raw.affinity as Record<string, unknown>;
    expect(() => parseLoadTestRun({ ...raw, config: { ...config, vadWorkerCount: 1 } }, "config key")).toThrow(LoadTestInputError);
    expect(() => parseLoadTestRun({ ...raw, affinity: { ...affinity, cpuList: [0, 2] } }, "affinity key")).toThrow(
      LoadTestInputError,
    );
    expect(() => parseLoadTestRun({ ...raw, vadWorkers: 1 }, "top key")).toThrow(LoadTestInputError);
    // The new fields parse.
    expect(parseLoadTestRun({ ...raw, config: { ...config, vadWorkers: 1 }, affinity: { ...affinity, cpuIndexes: [0, 2] } }).config.vadWorkers).toBe(1);
  });
});
