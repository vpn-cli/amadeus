// Locked test of subtask S4 (run 20261224-0930-loadtest). The verifier wrote it before the code.
import os from "node:os";
import { describe, expect, it } from "vitest";
import { cpuLoadPercent, cpuTimesSnapshot, readMachineInfo } from "./machine.js";

describe("cpuTimesSnapshot and cpuLoadPercent", () => {
  it("sums the times of all processors", () => {
    expect(
      cpuTimesSnapshot([
        { times: { user: 10, nice: 0, sys: 5, idle: 80, irq: 5 } },
        { times: { user: 20, nice: 0, sys: 10, idle: 60, irq: 10 } },
      ]),
    ).toEqual({ idle: 140, total: 200 });
  });

  it("gives the load between 2 snapshots", () => {
    expect(cpuLoadPercent({ idle: 1000, total: 2000 }, { idle: 1800, total: 3000 })).toBe(20);
    expect(cpuLoadPercent({ idle: 1000, total: 2000 }, { idle: 1000, total: 2000 })).toBeNull();
  });
});

describe("readMachineInfo", () => {
  it("gives the 6 facts of the machine and the CPU load", () => {
    const info = readMachineInfo(12.5);
    expect(Object.keys(info).sort()).toEqual(["cpuLoadBeforePercent", "cpuModel", "logicalCores", "nodeVersion", "os", "totalMemoryMiB"]);
    expect(info.logicalCores).toBeGreaterThanOrEqual(1);
    expect(info.logicalCores).toBe(os.cpus().length);
    expect(info.nodeVersion).toBe(process.version);
    expect(info.cpuLoadBeforePercent).toBe(12.5);
    expect(info.cpuModel.length).toBeGreaterThan(0);
    expect(info.cpuModel).toBe(info.cpuModel.trim());
    expect(info.os).toContain(os.release());
    expect(info.totalMemoryMiB).toBe(Math.round(os.totalmem() / 1048576));
    expect(readMachineInfo(null).cpuLoadBeforePercent).toBeNull();
  });

  it("has no host name and no user name", () => {
    const text = JSON.stringify(readMachineInfo(null));
    const host = os.hostname();
    if (host.length >= 3) expect(text).not.toContain(host);
    const user = os.userInfo().username;
    if (user.length >= 3) expect(text).not.toContain(user);
  });
});
