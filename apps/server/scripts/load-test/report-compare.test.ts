// Locked test of subtask F1.2 (run 20261225-1128-vadpool). The verifier wrote it before the code.
// Part 1 compares the full array of comparisonSentencesOf with toEqual for each rule of the interface.
// Part 2 renders a report from sample runs with pool configs, each stop reason and a run with generatorLimited.
// The sample runs are copies of the run file run-1.json of part 1 with a different name, time, config and result.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { type ConfigResult, comparisonSentencesOf, renderCapacityReport, resultLine } from "./report.js";
import { type LoadTestRun, parseLoadTestRun } from "./run-file.js";
import type { AffinityResult } from "./types.js";

const INTRO = "The next sentences compare each config that has VAD workers with the config that has 0 VAD workers and one logical processor.";
const NO_BASE =
  "This report compares no config, because no run has 0 VAD workers and a limit of one logical processor.";
const OVERLAP = "The results of the runs of the two configs overlap, so the load of the machine can be the cause of the difference.";
const NO_OVERLAP = "The results of the runs of the two configs do not overlap.";

/** A config result as configResultsOf gives it: calls is the minimum of runResults. */
function config(vadWorkers: number, processors: number | null, runResults: readonly number[], firstRun = 1): ConfigResult {
  return {
    vadWorkers,
    processors,
    runNumbers: runResults.map((_, i) => firstRun + i),
    runResults,
    calls: Math.min(...runResults),
  };
}

describe("comparisonSentencesOf", () => {
  it("gives a gain with no overlap", () => {
    const base = config(0, 1, [5, 6], 1);
    const pool = config(2, 2, [10, 12], 3);
    expect(comparisonSentencesOf([base, pool])).toEqual([
      INTRO,
      "The config with 2 VAD workers and 2 logical processors has a result of 10 calls (n = 2 runs).",
      "That is 5 calls more than the 5 calls with 0 VAD workers (n = 2 runs): a gain.",
      NO_OVERLAP,
    ]);
  });

  it("gives a loss with overlap", () => {
    const base = config(0, 1, [20, 30], 1);
    const pool = config(1, 3, [12, 25, 40], 3);
    expect(comparisonSentencesOf([base, pool])).toEqual([
      INTRO,
      "The config with 1 VAD worker and 3 logical processors has a result of 12 calls (n = 3 runs).",
      "That is 8 calls fewer than the 20 calls with 0 VAD workers (n = 2 runs): a loss.",
      OVERLAP,
    ]);
  });

  it("gives no gain and no sentence C for equal results", () => {
    const base = config(0, 1, [9, 11], 1);
    const pool = config(2, 2, [9, 9], 3);
    expect(comparisonSentencesOf([base, pool])).toEqual([
      INTRO,
      "The config with 2 VAD workers and 2 logical processors has a result of 9 calls (n = 2 runs).",
      "That is equal to the 9 calls with 0 VAD workers (n = 2 runs): no gain.",
    ]);
  });

  it("counts results that only touch at one value as an overlap", () => {
    const base = config(0, 1, [10, 20], 1);
    const pool = config(1, 2, [20, 30], 3);
    expect(comparisonSentencesOf([base, pool])).toEqual([
      INTRO,
      "The config with 1 VAD worker and 2 logical processors has a result of 20 calls (n = 2 runs).",
      "That is 10 calls more than the 10 calls with 0 VAD workers (n = 2 runs): a gain.",
      OVERLAP,
    ]);
  });

  it("writes no core limit for a pool config with processors null", () => {
    const base = config(0, 1, [10, 12], 1);
    const pool = config(1, null, [15, 16], 3);
    expect(comparisonSentencesOf([base, pool])).toEqual([
      INTRO,
      "The config with 1 VAD worker and no core limit has a result of 15 calls (n = 2 runs).",
      "That is 5 calls more than the 10 calls with 0 VAD workers (n = 2 runs): a gain.",
      NO_OVERLAP,
    ]);
  });

  it("uses the singular forms for the value 1", () => {
    expect(comparisonSentencesOf([config(0, 1, [2], 1), config(1, 1, [1], 2)])).toEqual([
      INTRO,
      "The config with 1 VAD worker and 1 logical processor has a result of 1 call (n = 1 run).",
      "That is 1 call fewer than the 2 calls with 0 VAD workers (n = 1 run): a loss.",
      NO_OVERLAP,
    ]);
    expect(comparisonSentencesOf([config(0, 1, [1, 3], 1), config(1, 2, [2, 4], 3)])).toEqual([
      INTRO,
      "The config with 1 VAD worker and 2 logical processors has a result of 2 calls (n = 2 runs).",
      "That is 1 call more than the 1 call with 0 VAD workers (n = 2 runs): a gain.",
      OVERLAP,
    ]);
    expect(comparisonSentencesOf([config(0, 1, [0, 4], 1), config(3, 1, [0], 3)])).toEqual([
      INTRO,
      "The config with 3 VAD workers and 1 logical processor has a result of 0 calls (n = 1 run).",
      "That is equal to the 0 calls with 0 VAD workers (n = 2 runs): no gain.",
    ]);
  });

  it("compares each pool config in the input sequence and skips the other configs with 0 VAD workers", () => {
    const configs = [
      config(0, 1, [7, 9], 1),
      config(0, 2, [50, 60], 3),
      config(1, 1, [8, 8], 5),
      config(2, 3, [3, 4], 7),
    ];
    expect(comparisonSentencesOf(configs)).toEqual([
      INTRO,
      "The config with 1 VAD worker and 1 logical processor has a result of 8 calls (n = 2 runs).",
      "That is 1 call more than the 7 calls with 0 VAD workers (n = 2 runs): a gain.",
      OVERLAP,
      "The config with 2 VAD workers and 3 logical processors has a result of 3 calls (n = 2 runs).",
      "That is 4 calls fewer than the 7 calls with 0 VAD workers (n = 2 runs): a loss.",
      NO_OVERLAP,
    ]);
  });

  it("gives an empty array when no config has VAD workers", () => {
    expect(comparisonSentencesOf([])).toEqual([]);
    expect(comparisonSentencesOf([config(0, 1, [7, 9])])).toEqual([]);
    expect(comparisonSentencesOf([config(0, 1, [7, 9]), config(0, 2, [10]), config(0, null, [11])])).toEqual([]);
    expect(comparisonSentencesOf([config(0, null, [11])])).toEqual([]);
  });

  it("gives the one sentence of rule b when pool configs exist and no config has 0 VAD workers and one logical processor", () => {
    expect(comparisonSentencesOf([config(1, 1, [10, 12])])).toEqual([NO_BASE]);
    expect(comparisonSentencesOf([config(0, null, [30]), config(0, 2, [31]), config(1, 1, [10]), config(2, 3, [20])])).toEqual([
      NO_BASE,
    ]);
  });
});

describe("resultLine with n", () => {
  it("gives n with the plural and the singular form", () => {
    expect(resultLine({ kind: "one_core", calls: 96, runs: 2 })).toBe("Result: 96 concurrent calls on one core (n = 2 runs).");
    expect(resultLine({ kind: "one_core", calls: 7, runs: 1 })).toBe("Result: 7 concurrent calls on one core (n = 1 run).");
    expect(resultLine({ kind: "no_one_core_claim" })).toBe("Result: no result for one core.");
    expect(resultLine({ kind: "no_measurement" })).toBe("Result: no measurement.");
  });
});

// ---- Part 2: the rendered report -------------------------------------------------------------------

const RUN_1_FILE = fileURLToPath(new URL("../../../../docs/capacity-runs/run-1.json", import.meta.url));
const TEMPLATE: LoadTestRun = parseLoadTestRun(JSON.parse(readFileSync(RUN_1_FILE, "utf8")), "run-1.json");
const HEADER_RESULT = "| Run | Date (UTC) | Core limit | Largest N that passes | Smallest N that fails | Stop reason |";

interface SampleResult {
  readonly maxPassingCalls: number;
  readonly stopReason: "resolved" | "max_reached" | "time_limit";
  readonly generatorLimited: boolean;
}

/** A run of the config (vadWorkers, processors) with the --cpus number form for 2 or more processors. */
function sampleRun(name: string, minute: number, vadWorkers: number, processors: readonly number[], result: SampleResult): LoadTestRun {
  const mask = processors.reduce((sum, index) => sum + 2 ** index, 0);
  const affinity: AffinityResult = {
    requested: "one-core",
    limited: true,
    method: "windows-processor-affinity",
    cpuIndex: Math.min(...processors),
    ...(processors.length > 1 ? { cpuIndexes: [...processors] } : {}),
    detail: `ProcessorAffinity of the process set to the mask ${mask}; read-back ${mask}`,
  };
  const cpusOption = processors.length > 1 ? ` --cpus=${processors.length}` : "";
  const workersOption = vadWorkers > 0 ? ` --vad-workers=${vadWorkers}` : "";
  return {
    ...TEMPLATE,
    name,
    note: null,
    startedAt: `2026-12-25T11:${String(minute).padStart(2, "0")}:00.000Z`,
    command: `pnpm load-test --name=${name}${workersOption}${cpusOption}`,
    affinity,
    config: { ...TEMPLATE.config, vadWorkers },
    result: {
      ...TEMPLATE.result,
      maxPassingCalls: result.maxPassingCalls,
      firstFailingCalls: result.stopReason === "resolved" ? result.maxPassingCalls + 1 : null,
      stopReason: result.stopReason,
      generatorLimited: result.generatorLimited,
    },
  };
}

/** Run numbers of the report = the minute + 1, because the report sorts the runs by startedAt. */
const SAMPLE_RUNS: readonly LoadTestRun[] = [
  sampleRun("pool-c2", 5, 2, [0, 1, 2], { maxPassingCalls: 25, stopReason: "resolved", generatorLimited: false }),
  sampleRun("base-1", 0, 0, [0], { maxPassingCalls: 20, stopReason: "resolved", generatorLimited: false }),
  sampleRun("base-2", 1, 0, [0], { maxPassingCalls: 30, stopReason: "max_reached", generatorLimited: false }),
  sampleRun("pool-a", 2, 1, [0], { maxPassingCalls: 40, stopReason: "time_limit", generatorLimited: false }),
  sampleRun("pool-b", 3, 1, [0], { maxPassingCalls: 50, stopReason: "resolved", generatorLimited: true }),
  sampleRun("pool-c1", 4, 2, [0, 1, 2], { maxPassingCalls: 10, stopReason: "resolved", generatorLimited: false }),
];

const LIMIT_ITEMS = [
  "- The script reads the run files of one directory only. It does not read a directory below that directory.",
  "- A comparison of two configs uses the minimum result of each config. With a small n, a difference can come from the load of the machine.",
  "- A config with more logical processors gives more CPU time to all threads of the server process. Thus a gain does not prove that the VAD workers are the cause.",
];

function lineIndex(lines: readonly string[], line: string): number {
  const index = lines.indexOf(line);
  expect(index, `line not found: ${line}`).toBeGreaterThanOrEqual(0);
  return index;
}

/** The lines from the heading to the next heading of the same or a higher level. */
function section(text: string, heading: string): string[] {
  const lines = text.split("\n");
  const start = lineIndex(lines, heading);
  const level = /^#+/.exec(heading)?.[0].length ?? 1;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const hashes = /^(#+) /.exec(lines[i] ?? "");
    if (hashes !== null && (hashes[1] ?? "").length <= level) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end);
}

/** Prose sentences: table rows, headings and code blocks are not counted. A code span is one word. */
function sentencesOf(lines: readonly string[]): string[] {
  const units: string[] = [];
  let current: string | null = null;
  let fence = false;
  const flush = (): void => {
    if (current !== null && current.trim() !== "") units.push(current.trim());
    current = null;
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith("```")) {
      fence = !fence;
      flush();
      continue;
    }
    if (fence) continue;
    if (line === "" || line.startsWith("|") || line.startsWith("#")) {
      flush();
      continue;
    }
    const item = /^(?:[-*+]|\d+\.)\s+(.*)$/.exec(line);
    if (item !== null) {
      flush();
      current = item[1] ?? "";
    } else current = current === null ? line : `${current} ${line}`;
  }
  flush();
  const plain = (text: string): string => text.replace(/`[^`\n]*`/g, "CODE").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  return units.flatMap((unit) => plain(unit).split(/(?<=[.!?])\s+/)).filter((sentence) => sentence.trim() !== "");
}
const wordCount = (sentence: string): number => sentence.split(/\s+/).filter((word) => /[A-Za-z0-9]/.test(word)).length;

describe("renderCapacityReport: n in section 4 and the comparison with 0 VAD workers", () => {
  const TEXT = renderCapacityReport(SAMPLE_RUNS);
  const RESULT = section(TEXT, "## 4. Result");
  const LIMITS = section(TEXT, "## 6. Limits");

  it("gives the result line with n of the runs with 0 VAD workers", () => {
    expect(RESULT.filter((line) => line.startsWith("Result:"))).toEqual(["Result: 20 concurrent calls on one core (n = 2 runs)."]);
  });

  it("has the n line one empty line before the table of the runs", () => {
    const index = lineIndex(RESULT, "Each row of the next table gives the result of one run (n = 1 run).");
    expect(RESULT.slice(index, index + 3)).toEqual(["Each row of the next table gives the result of one run (n = 1 run).", "", HEADER_RESULT]);
  });

  it("has the default core limit lines and then the comparison sentences after the n line of the config table", () => {
    const index = lineIndex(RESULT, "The value n is the number of runs of the config.");
    expect(RESULT.slice(index, index + 11)).toEqual([
      "The value n is the number of runs of the config.",
      "The default core limit of the load test is one logical processor.",
      "A command with no `--cpus` option uses this default.",
      "",
      INTRO,
      "The config with 1 VAD worker and 1 logical processor has a result of 40 calls (n = 2 runs).",
      "That is 20 calls more than the 20 calls with 0 VAD workers (n = 2 runs): a gain.",
      NO_OVERLAP,
      "The config with 2 VAD workers and 3 logical processors has a result of 10 calls (n = 2 runs).",
      "That is 10 calls fewer than the 20 calls with 0 VAD workers (n = 2 runs): a loss.",
      OVERLAP,
    ]);
  });

  it("has the lower-limit sentences in the new form only", () => {
    const lower = RESULT.filter((line) => line.includes("lower limit"));
    expect(lower).toEqual([
      "Run 2: each step up to the maximum N of the step plan passed. Thus 30 calls (n = 1 run) is a lower limit of the capacity.",
      "Run 3: the time limit stopped the search before its end. Thus 40 calls (n = 1 run) is a lower limit of the capacity.",
      "Run 4: at the smallest N that fails, only condition 11 (mic frame lateness) failed. The load generator was late. Thus 50 calls (n = 1 run) is a lower limit of the capacity.",
    ]);
  });

  it("gives n in each line of section 4 that is not a table row and that has a number of calls", () => {
    const withCalls = RESULT.filter((line) => !line.startsWith("|") && /\b\d+ calls?\b/.test(line));
    expect(withCalls.length).toBeGreaterThanOrEqual(7);
    expect(withCalls.filter((line) => !line.includes("(n = "))).toEqual([]);
  });

  it("has the 3 new Limits items after the 12 items of part 1, in sequence", () => {
    const last = "- Two logical processors can be the two hardware threads of one core. The Core limit row of each run gives the indexes.";
    const index = lineIndex(LIMITS, last);
    expect(LIMITS.slice(index, index + 4)).toEqual([last, ...LIMIT_ITEMS]);
    expect(LIMITS.filter((line) => line.startsWith("- ") && !line.startsWith("- Run "))).toHaveLength(15);
  });

  it("has a maximum of 25 words in each sentence of sections 4 and 6", () => {
    const long = [...sentencesOf(RESULT), ...sentencesOf(LIMITS)].filter((sentence) => wordCount(sentence) > 25);
    expect(long).toEqual([]);
  });

  it("gives the sentence of rule b when no run has 0 VAD workers and one logical processor", () => {
    const pools = SAMPLE_RUNS.filter((run) => run.config.vadWorkers !== 0);
    const text = renderCapacityReport(pools);
    expect(section(text, "## 4. Result")).toContain(NO_BASE);
    expect(section(text, "## 4. Result")).not.toContain(INTRO);
  });
});
