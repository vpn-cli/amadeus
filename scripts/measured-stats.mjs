// Prints the statistics of the measured values of 2026-12-24 (docs/data/measured-2026-12-24.json).
// Usage from the repository root: node scripts/measured-stats.mjs latency|bargein
//   latency: the median and the p90 of total_ms and total_client_ms of live call 1, with the
//            nearest-rank method of docs/capacity-report.md. Turns with a null value are not samples.
//   bargein: the median, the p90 and the max of onset_to_stop_ms of the barge-in run, with the
//            quantile rule of apps/web/e2e/bargein.e2e.ts (linear interpolation).
// The test packages/evals/src/docs/measured-2026-12-24.test.ts computes the same values and
// compares them with the docs.
import { readFileSync } from "node:fs";
import process from "node:process";
import { URL } from "node:url";

const data = JSON.parse(readFileSync(new URL("../docs/data/measured-2026-12-24.json", import.meta.url), "utf8"));

const round1 = (value) => (Math.round(value * 10) / 10).toFixed(1);

/** The item at index ceil(p / 100 * n) - 1 of the sorted samples. */
function nearestRank(sorted, p) {
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

/** The quantile of apps/web/e2e/bargein.e2e.ts: linear interpolation at index (n - 1) * p. */
function interpolated(sorted, p) {
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

const ascending = (values) => [...values].sort((a, b) => a - b);
const out = [];
const mode = process.argv[2];

if (mode === "latency") {
  const call = data.liveCall1;
  out.push(`live call 1, session ${call.sessionId}, commit ${call.commit}, nearest-rank method`);
  for (const field of ["total_ms", "total_client_ms"]) {
    const sorted = ascending(call.turns.map((t) => t[field]).filter((v) => v !== null));
    out.push(
      `${field}: n = ${sorted.length}, median = ${round1(nearestRank(sorted, 50))} ms, p90 = ${round1(nearestRank(sorted, 90))} ms, sorted (ms): ${sorted.map(round1).join(" ")}`,
    );
  }
} else if (mode === "bargein") {
  const run = data.bargeIn;
  const sorted = ascending(run.trials.map((t) => t.onset_to_stop_ms));
  const misfires = run.trials.reduce((sum, t) => sum + t.misfires, 0);
  out.push(`barge-in run, tree ${run.tree}, quantile rule of apps/web/e2e/bargein.e2e.ts`);
  out.push(
    `onset_to_stop_ms: n = ${sorted.length}, median = ${round1(interpolated(sorted, 0.5))} ms, p90 = ${round1(interpolated(sorted, 0.9))} ms, max = ${round1(sorted[sorted.length - 1])} ms, misfires = ${misfires}`,
  );
  out.push(`sorted onset_to_stop_ms (ms): ${sorted.map(round1).join(" ")}`);
} else {
  process.stderr.write("usage: node scripts/measured-stats.mjs latency|bargein\n");
  process.exitCode = 2;
}
if (out.length > 0) process.stdout.write(`${out.join("\n")}\n`);
