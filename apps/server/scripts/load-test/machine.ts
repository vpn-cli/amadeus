/**
 * The facts of the machine for the capacity report, and the total CPU load of the machine.
 * It gives no host name and no user name.
 */
import os from "node:os";
import { round1 } from "./stats.js";
import type { MachineInfo } from "./types.js";

/** The sums of the CPU times of all logical processors, in milliseconds. */
export interface CpuTimesSnapshot {
  readonly idle: number;
  readonly total: number;
}

/** Sums the times of all entries. total = user + nice + sys + idle + irq. */
export function cpuTimesSnapshot(
  cpus: readonly {
    readonly times: {
      readonly user: number;
      readonly nice: number;
      readonly sys: number;
      readonly idle: number;
      readonly irq: number;
    };
  }[],
): CpuTimesSnapshot {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

/** The total CPU load between 2 snapshots, in percent with one decimal place. Null if no time went by. */
export function cpuLoadPercent(before: CpuTimesSnapshot, after: CpuTimesSnapshot): number | null {
  const totalDelta = after.total - before.total;
  if (totalDelta <= 0) return null;
  const idleDelta = after.idle - before.idle;
  return round1(100 * (1 - idleDelta / totalDelta));
}

/** The total CPU load of the machine in a sample of sampleMs milliseconds (default 1000). */
export async function sampleCpuLoadPercent(sampleMs = 1000): Promise<number | null> {
  const before = cpuTimesSnapshot(os.cpus());
  await new Promise<void>((resolve) => setTimeout(resolve, sampleMs));
  const after = cpuTimesSnapshot(os.cpus());
  return cpuLoadPercent(before, after);
}

/** The machine facts of the report, with the CPU load before the measurement. */
export function readMachineInfo(cpuLoadBeforePercent: number | null): MachineInfo {
  const cpus = os.cpus();
  const model = cpus[0]?.model.trim() ?? "";
  return {
    cpuModel: model.length > 0 ? model : "unknown",
    logicalCores: cpus.length,
    os: `${os.type()} ${os.release()} ${os.arch()}`,
    nodeVersion: process.version,
    totalMemoryMiB: Math.round(os.totalmem() / 1048576),
    cpuLoadBeforePercent,
  };
}
