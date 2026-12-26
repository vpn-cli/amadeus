// Keyless check of the measured values of 2026-12-24.
// The data file docs/data/measured-2026-12-24.json holds the source values of live call 1 and of the
// barge-in run on tree f31c668. This test computes each median, p90 and n again from the data file.
// It fails if docs/call-cost.md, docs/live-call-1.md or docs/bargein-report.md give a different number.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";

function repoText(relativePath: string): string {
  const file = fileURLToPath(new URL(`../../../../${relativePath}`, import.meta.url));
  return readFileSync(file, "utf8").replace(/\r\n/g, "\n");
}

/** The lines of a Markdown section: from its heading to the next heading of the same level or a higher level. */
function section(doc: string, heading: string): string {
  const lines = doc.split("\n");
  const start = lines.indexOf(heading);
  if (start < 0) throw new Error(`no heading "${heading}"`);
  const level = heading.indexOf(" ");
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const marks = /^(#+) /.exec(lines[i] ?? "");
    if (marks?.[1] !== undefined && marks[1].length <= level) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

/** The lines of each fenced code block of a text. */
function fencedBlocks(text: string): string[][] {
  return [...text.matchAll(/^```[a-z]*\n([\s\S]*?)\n```$/gm)].map((m) => (m[1] ?? "").split("\n"));
}

/** Rounds to 0.1 and writes one decimal, as the docs and scripts/measured-stats.mjs do. */
function fixed1(value: number): string {
  return (Math.round(value * 10) / 10).toFixed(1);
}

/** The nearest-rank method of docs/capacity-report.md section 1: the item at index ceil(p / 100 * n) - 1. */
function nearestRank(sorted: readonly number[], p: number): number {
  const value = sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
  if (value === undefined) throw new Error("no sample");
  return value;
}

/** The quantile rule of apps/web/e2e/bargein.e2e.ts: linear interpolation at index (n - 1) * p. */
function interpolated(sorted: readonly number[], p: number): number {
  const idx = (sorted.length - 1) * p;
  const lo = sorted[Math.floor(idx)];
  const hi = sorted[Math.ceil(idx)];
  if (lo === undefined || hi === undefined) throw new Error("no sample");
  const frac = idx - Math.floor(idx);
  return lo * (1 - frac) + hi * frac;
}

function ascending(values: readonly number[]): number[] {
  return [...values].sort((a, b) => a - b);
}

const ms = z.number().nonnegative();
const commit = z.string().regex(/^[0-9a-f]{7}$/);
const source = z.enum(["adapter", "pipeline"]);
const count = z.number().int().nonnegative();

// Strict objects: the data file holds only numbers, outcome codes, error codes, model names and the session ID.
const CostLine = z.discriminatedUnion("stage", [
  z.strictObject({ stage: z.literal("stt"), adapter: z.string(), audioS: ms, source, costUsd: ms }),
  z.strictObject({
    stage: z.literal("llm"),
    adapter: z.string(),
    model: z.string(),
    promptTokens: count,
    completionTokens: count,
    requests: count,
    requestsWithoutUsage: count,
    costUsd: ms,
  }),
  z.strictObject({ stage: z.literal("tts"), adapter: z.string(), chars: count, source, costUsd: ms }),
]);

const Data = z.strictObject({
  version: z.literal(1),
  measuredOn: z.literal("2026-12-24"),
  liveCall1: z.strictObject({
    sessionId: z.uuid(),
    commit,
    llmModels: z.array(z.string()).min(1),
    cost: z.strictObject({
      priceTableCommit: commit,
      callDurationS: z.number().positive(),
      lines: z.array(CostLine).min(1),
      totalCostUsd: ms,
      costPerMinuteUsd: ms,
    }),
    turns: z
      .array(
        z.strictObject({
          turn_id: z.number().int().positive(),
          outcome: z.enum(["ok", "interrupted", "fallback", "error"]),
          vad_end_ms: ms.nullable(),
          stt_final_ms: ms.nullable(),
          llm_first_token_ms: ms.nullable(),
          tool_ms: ms.nullable(),
          tts_first_audio_ms: ms.nullable(),
          total_ms: ms.nullable(),
          total_client_ms: ms.nullable(),
        }),
      )
      .min(1),
    errors: z.array(z.strictObject({ turn_id: z.number().int().positive(), stage: z.string(), code: z.string() })),
  }),
  bargeIn: z.strictObject({
    tree: commit,
    passRule: z.strictObject({ medianMaxMs: ms, p90MaxMs: ms, misfires: count }),
    cpuBefore: z.strictObject({ sampleS: z.number().positive(), percent: z.array(z.number().min(0).max(100)).min(1) }),
    trials: z
      .array(z.strictObject({ trial: z.number().int().positive(), onset_to_stop_ms: ms, audioCtxLatencyMs: ms, triggers: count, misfires: count }))
      .min(1),
    reported: z.strictObject({
      n: count,
      onset_to_stop_ms: z.strictObject({ median: ms, p90: ms, max: ms }),
      detect_to_stop_ms: z.strictObject({ median: ms, p90: ms, max: ms }),
      onset_to_stop_acoustic_ms: z.strictObject({ median: ms, max: ms }),
      triggers: count,
      misfires: count,
    }),
  }),
});

const data = Data.parse(JSON.parse(repoText("docs/data/measured-2026-12-24.json")));
const call = data.liveCall1;
const run = data.bargeIn;

describe("the statistics rules of this test", () => {
  it("nearest rank gives the item at index ceil(p / 100 * n) - 1", () => {
    const ten = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(nearestRank(ten, 50)).toBe(5);
    expect(nearestRank(ten, 90)).toBe(9);
    const seven = [1, 2, 3, 4, 5, 6, 7];
    expect(nearestRank(seven, 50)).toBe(4);
    expect(nearestRank(seven, 90)).toBe(7);
  });

  it("interpolation gives the quantile of apps/web/e2e/bargein.e2e.ts", () => {
    const ten = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(interpolated(ten, 0.5)).toBeCloseTo(5.5, 9);
    expect(interpolated(ten, 0.9)).toBeCloseTo(9.1, 9);
  });
});

describe("docs/call-cost.md, section Real cost for each minute", () => {
  const text = section(repoText("docs/call-cost.md"), "## Real cost for each minute");
  const cost = call.cost;

  it("copies each line of the cost report of the data file", () => {
    const sum = (pick: (line: z.infer<typeof CostLine>) => number): number =>
      cost.lines.reduce((total, line) => total + pick(line), 0);
    const expected = [
      `Session: ${call.sessionId}`,
      `Call duration: ${cost.callDurationS.toFixed(3)} s`,
      ...cost.lines.map((line) => {
        if (line.stage === "stt") {
          return `STT ${line.adapter}: ${line.audioS.toFixed(3)} s of audio (source: ${line.source}), cost ${line.costUsd.toFixed(6)} USD`;
        }
        if (line.stage === "llm") {
          return `LLM ${line.adapter} ${line.model}: ${line.promptTokens} prompt tokens, ${line.completionTokens} completion tokens, ${line.requests} requests, ${line.requestsWithoutUsage} requests with no usage, cost ${line.costUsd.toFixed(6)} USD`;
        }
        return `TTS ${line.adapter}: ${line.chars} characters (source: ${line.source}), cost ${line.costUsd.toFixed(6)} USD`;
      }),
      `Total usage: ${sum((l) => (l.stage === "stt" ? l.audioS : 0)).toFixed(3)} s of STT audio, ${sum((l) => (l.stage === "llm" ? l.promptTokens : 0))} LLM prompt tokens, ${sum((l) => (l.stage === "llm" ? l.completionTokens : 0))} LLM completion tokens, ${sum((l) => (l.stage === "tts" ? l.chars : 0))} TTS characters`,
      `Total cost: ${cost.totalCostUsd.toFixed(6)} USD`,
      `Cost for each minute: ${cost.costPerMinuteUsd.toFixed(6)} USD`,
    ];
    expect(fencedBlocks(text)[0]).toEqual(expected);
  });

  it("has a total and a cost for each minute that agree with the lines and the call length", () => {
    const lineSum = cost.lines.reduce((total, line) => total + line.costUsd, 0);
    // Each line and the total are rounded to 0.000001 USD.
    expect(Math.abs(lineSum - cost.totalCostUsd)).toBeLessThanOrEqual(0.0000005 * (cost.lines.length + 1) + 1e-12);
    const perMinute = cost.totalCostUsd / (cost.callDurationS / 60);
    expect(Math.abs(perMinute - cost.costPerMinuteUsd)).toBeLessThanOrEqual(0.000001);
  });

  it("gives the result with n, the call length, the commits and the session ID", () => {
    expect(text).toContain(`The cost for each minute was ${cost.costPerMinuteUsd.toFixed(6)} USD at list prices (n = 1 call).`);
    expect(text).toContain(`The total cost of the call was ${cost.totalCostUsd.toFixed(6)} USD (n = 1 call).`);
    expect(text).toContain(`The call length was ${cost.callDurationS.toFixed(3)} s (n = 1 call).`);
    expect(text).toContain(`The call used the real adapters on commit \`${call.commit}\`.`);
    expect(text).toContain(`The cost script used the price table of commit \`${cost.priceTableCommit}\`.`);
    expect(text).toContain(`The session ID is \`${call.sessionId}\`.`);
  });

  it("names the summary request of the LLM lines", () => {
    const summaryLine = cost.lines.find((line) => line.stage === "llm" && line.model === "openai/gpt-oss-20b");
    expect(summaryLine?.stage === "llm" ? summaryLine.requests : undefined).toBe(1);
    expect(text).toContain("the LLM lines include the summary request: 1 request of `openai/gpt-oss-20b`.");
  });
});

describe("docs/live-call-1.md, section Latency of a real voice", () => {
  const text = section(repoText("docs/live-call-1.md"), "## Latency of a real voice");
  const cell = (value: number | null): string => (value === null ? "null" : fixed1(value));

  it("has one table row for each turn, with each value rounded to 0.1 ms", () => {
    for (const t of call.turns) {
      const row = [
        String(t.turn_id),
        `\`${t.outcome}\``,
        cell(t.vad_end_ms),
        cell(t.stt_final_ms),
        cell(t.llm_first_token_ms),
        cell(t.tool_ms),
        cell(t.tts_first_audio_ms),
        cell(t.total_ms),
        cell(t.total_client_ms),
      ];
      expect(text).toContain(`| ${row.join(" | ")} |`);
    }
    const rows = text.split("\n").filter((line) => /^\| \d+ \|/.test(line));
    expect(rows).toHaveLength(call.turns.length);
    expect(text).toContain(`The field has ${call.turns.length} rows (n = ${call.turns.length} turns).`);
  });

  for (const field of ["total_ms", "total_client_ms"] as const) {
    it(`gives the nearest-rank median, p90 and n of ${field}`, () => {
      const sorted = ascending(
        call.turns.flatMap((t) => {
          const value = t[field];
          return value === null ? [] : [value];
        }),
      );
      const n = sorted.length;
      const median = fixed1(nearestRank(sorted, 50));
      const p90 = fixed1(nearestRank(sorted, 90));
      expect(text).toContain(
        `${field}: n = ${n}, median = ${median} ms, p90 = ${p90} ms, sorted (ms): ${sorted.map(fixed1).join(" ")}`,
      );
      expect(text).toContain(`The median of \`${field}\` is ${median} ms, and the p90 is ${p90} ms (n = ${n} turns).`);
    });
  }

  it("gives n of the turns with a value in the limits", () => {
    const n = call.turns.filter((t) => t.total_ms !== null).length;
    expect(text).toContain(`The sample is 1 call with 1 speaker (n = ${n} turns with a value).`);
    expect(text).toContain(`With n = ${n} samples, the p90 of the nearest-rank method is the largest sample.`);
    expect(text).toContain(`on commit \`${call.commit}\`.`);
  });
});

describe("docs/bargein-report.md, section Run of 2026-12-24 on tree f31c668", () => {
  const text = section(repoText("docs/bargein-report.md"), `## Run of 2026-12-24 on tree ${run.tree}`);
  const onset = ascending(run.trials.map((t) => t.onset_to_stop_ms));
  const n = onset.length;
  const median = interpolated(onset, 0.5);
  const p90 = interpolated(onset, 0.9);
  const max = Math.max(...onset);
  const misfires = run.trials.reduce((total, t) => total + t.misfires, 0);
  const triggers = run.trials.reduce((total, t) => total + t.triggers, 0);

  it("computes the median, p90, max, misfires and n of the run log from the trials", () => {
    expect(n).toBe(run.reported.n);
    expect(fixed1(median)).toBe(fixed1(run.reported.onset_to_stop_ms.median));
    expect(fixed1(p90)).toBe(fixed1(run.reported.onset_to_stop_ms.p90));
    expect(fixed1(max)).toBe(fixed1(run.reported.onset_to_stop_ms.max));
    expect(misfires).toBe(run.reported.misfires);
    expect(triggers).toBe(run.reported.triggers);
    const acousticMax = Math.max(...run.trials.map((t) => t.onset_to_stop_ms + t.audioCtxLatencyMs));
    expect(fixed1(acousticMax)).toBe(fixed1(run.reported.onset_to_stop_acoustic_ms.max));
  });

  it("copies the summary lines of the run log", () => {
    const r = run.reported;
    expect(fencedBlocks(text)[0]).toEqual([
      `Runs (n): ${n}`,
      `onset_to_stop_ms (ms): median=${fixed1(median)}, p90=${fixed1(p90)}, max=${fixed1(max)}`,
      `detect_to_stop_ms (ms): median=${fixed1(r.detect_to_stop_ms.median)}, p90=${fixed1(r.detect_to_stop_ms.p90)}, max=${fixed1(r.detect_to_stop_ms.max)}`,
      `onset_to_stop_acoustic_ms (ms): median=${fixed1(r.onset_to_stop_acoustic_ms.median)}, max=${fixed1(r.onset_to_stop_acoustic_ms.max)}`,
      `vad-web during playback: triggers=${triggers}, misfires=${misfires}`,
    ]);
  });

  it("has one table row for each trial", () => {
    for (const t of run.trials) {
      expect(text).toContain(`| ${t.trial} | ${fixed1(t.onset_to_stop_ms)} ms | ${fixed1(t.audioCtxLatencyMs)} ms | ${t.misfires} |`);
    }
    expect(text.split("\n").filter((line) => /^\| \d+ \| /.test(line))).toHaveLength(n);
  });

  it("gives the output of the stats command", () => {
    expect(fencedBlocks(text)[1]).toEqual([
      `barge-in run, tree ${run.tree}, quantile rule of apps/web/e2e/bargein.e2e.ts`,
      `onset_to_stop_ms: n = ${n}, median = ${fixed1(median)} ms, p90 = ${fixed1(p90)} ms, max = ${fixed1(max)} ms, misfires = ${misfires}`,
      `sorted onset_to_stop_ms (ms): ${onset.map(fixed1).join(" ")}`,
    ]);
  });

  it("gives the pass rule and the result against it", () => {
    const rule = run.passRule;
    expect(text).toContain(`1. The median of \`onset_to_stop_ms\` is ${rule.medianMaxMs} ms or less.`);
    expect(text).toContain(`2. The p90 of \`onset_to_stop_ms\` is ${rule.p90MaxMs} ms or less.`);
    expect(text).toContain(`3. The count of misfires is ${rule.misfires}.`);
    expect(Number(fixed1(median))).toBeLessThanOrEqual(rule.medianMaxMs);
    expect(Number(fixed1(p90))).toBeLessThanOrEqual(rule.p90MaxMs);
    expect(misfires).toBe(rule.misfires);
    expect(text).toContain(`- The median of \`onset_to_stop_ms\` is ${fixed1(median)} ms. The limit is ${rule.medianMaxMs} ms. Pass.`);
    expect(text).toContain(`- The p90 of \`onset_to_stop_ms\` is ${fixed1(p90)} ms. The limit is ${rule.p90MaxMs} ms. Pass.`);
    expect(text).toContain(`- The count of misfires is ${misfires}. Pass.`);
    expect(text).toContain(`The maximum of \`onset_to_stop_ms\` was ${fixed1(max)} ms (n = ${n} trials).`);
  });

  it("gives the CPU load before the run and the trials with a high audioCtxLatencyMs", () => {
    const cpu = run.cpuBefore;
    expect(new Set(cpu.percent).size).toBe(1);
    expect(text).toContain(
      `was ${cpu.percent[0]} % in each of ${cpu.percent.length} samples of ${cpu.sampleS} s (n = ${cpu.percent.length} samples).`,
    );
    const latencies = ascending([...new Set(run.trials.map((t) => t.audioCtxLatencyMs))]);
    expect(latencies).toHaveLength(2);
    const [low, high] = latencies as [number, number];
    const highTrials = run.trials.filter((t) => t.audioCtxLatencyMs === high).map((t) => t.trial);
    const lowCount = run.trials.filter((t) => t.audioCtxLatencyMs === low).length;
    expect(text).toContain(
      `\`audioCtxLatencyMs\` was ${fixed1(high)} ms in ${highTrials.length} trials (trials ${highTrials.join(" and ")}) and ${fixed1(low)} ms in ${lowCount} trials (n = ${n} trials).`,
    );
    expect(text).toContain(`The maximum is ${fixed1(run.reported.onset_to_stop_acoustic_ms.max)} ms (n = ${n} trials).`);
  });
});
