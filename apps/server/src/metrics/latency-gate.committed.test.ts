import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type LatencyBaseline,
  type LatencyStats,
  compareLatency,
  parseLatencyBaseline,
  parseLatencyStats,
  renderLatencyGateText,
} from "./latency-gate.js";

// CI runs no bench (docs/latency-gate.md). This test compares the committed
// snapshot with the committed baseline, so a slower snapshot fails CI.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../../..");
const BASELINE_FILE = path.join(REPO_ROOT, "docs", "latency-baseline.json");
const SNAPSHOT_FILE = path.join(REPO_ROOT, "docs", "latency-snapshot.json");
const SPEC_TARGET_MS = 1500;

async function readJson(file: string): Promise<unknown> {
  return JSON.parse(await readFile(file, "utf8")) as unknown;
}

describe("committed latency baseline and snapshot", () => {
  let rawBaseline: unknown;
  let rawSnapshot: unknown;
  let baseline: LatencyBaseline;
  let snapshot: LatencyStats;

  beforeAll(async () => {
    rawBaseline = await readJson(BASELINE_FILE);
    rawSnapshot = await readJson(SNAPSHOT_FILE);
    baseline = parseLatencyBaseline(rawBaseline);
    snapshot = parseLatencyStats(rawSnapshot);
  });

  it("both files parse", () => {
    expect(() => parseLatencyBaseline(rawBaseline)).not.toThrow();
    expect(() => parseLatencyStats(rawSnapshot)).not.toThrow();
    expect(baseline.checks.length).toBeGreaterThan(0);
  });

  it("the snapshot passes the gate against the baseline", () => {
    const result = compareLatency(baseline, snapshot);
    expect(result.passed, renderLatencyGateText(result, baseline, snapshot)).toBe(true);
  });

  it("each check of the baseline runs on the snapshot (no low_n, no no_baseline)", () => {
    const result = compareLatency(baseline, snapshot);
    const skipped = result.checks
      .filter((check) => check.status === "low_n" || check.status === "no_baseline")
      .map((check) => `${check.slice}/${check.stage}/${check.stat}: ${check.status}`);
    expect(skipped).toEqual([]);
  });

  it.each(["total_ms", "total_client_ms"] as const)(
    "the baseline has the check all/%s/median with maxMs <= 1500 (the spec target)",
    (stage) => {
      const check = baseline.checks.find(
        (c) => c.slice === "all" && c.stage === stage && c.stat === "median",
      );
      expect(check).toBeDefined();
      expect(check?.maxMs).not.toBeNull();
      expect(check?.maxMs ?? Infinity).toBeLessThanOrEqual(SPEC_TARGET_MS);
    },
  );
});
