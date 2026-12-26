// Locked test of subtask S5 (run 20261225-1128-vadpool). The verifier wrote it before the code.
// The sample runs are copies of the run file run-1.json of part 1 with a different name, time, config and result.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HEADER_CONFIG, configResultsOf, headlineOf, renderCapacityReport } from "./report.js";
import { type LoadTestRun, parseLoadTestRun } from "./run-file.js";
import type { AffinityResult } from "./types.js";

const RUN_1_FILE = fileURLToPath(new URL("../../../../docs/capacity-runs/run-1.json", import.meta.url));
const TEMPLATE: LoadTestRun = parseLoadTestRun(JSON.parse(readFileSync(RUN_1_FILE, "utf8")), "run-1.json");

const HEADER_RESULT = "| Run | Date (UTC) | Core limit | Largest N that passes | Smallest N that fails | Stop reason |";
const HEADER_FACTS = "| Item | Value |";
const FORBIDDEN = ["ensure", "verify", "utilize", "leverage", "commence", "initiate", "terminate", "facilitate", "perform"];

/** A run of the config (vadWorkers, processors). processors null: no core limit. */
function configRun(
  name: string,
  minute: number,
  vadWorkers: number,
  processors: readonly number[] | null,
  maxPassingCalls: number,
): LoadTestRun {
  const affinity: AffinityResult =
    processors === null
      ? { requested: "none", limited: false, method: "none", cpuIndex: null, detail: "not requested" }
      : {
          requested: "one-core",
          limited: true,
          method: "windows-processor-affinity",
          cpuIndex: Math.min(...processors),
          ...(processors.length > 1 ? { cpuIndexes: [...processors] } : {}),
          detail: `ProcessorAffinity of the process set to the mask ${processors.reduce((sum, index) => sum + 2 ** index, 0)}; read-back ${processors.reduce((sum, index) => sum + 2 ** index, 0)}`,
        };
  const cpusOption = processors === null ? " --affinity=none" : processors.length > 1 ? ` --cpus=${processors.join(",")}` : "";
  return {
    ...TEMPLATE,
    name,
    startedAt: `2026-12-25T10:${String(minute).padStart(2, "0")}:00.000Z`,
    command: `pnpm load-test --name=${name} --vad-workers=${vadWorkers}${cpusOption}`,
    affinity,
    config: { ...TEMPLATE.config, vadWorkers },
    result: { ...TEMPLATE.result, maxPassingCalls, stopReason: "resolved", generatorLimited: false },
  };
}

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

function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

/** The body rows of the table with this header line. */
function tableRows(lines: readonly string[], header: string): string[][] {
  const start = lineIndex(lines, header);
  const rows: string[][] = [];
  for (let i = start + 2; i < lines.length && (lines[i] ?? "").startsWith("|"); i += 1) rows.push(cells(lines[i] ?? ""));
  return rows;
}

function factValue(lines: readonly string[], item: string): string {
  const row = tableRows(lines, HEADER_FACTS).find((values) => values[0] === item);
  expect(row, `fact row ${item}`).toBeDefined();
  return row?.[1] ?? "";
}

/** Prose sentences, by the count rules of the locked report test: table rows, headings and code blocks are not counted. */
function sentencesOf(markdown: string): string[] {
  const units: string[] = [];
  let current: string | null = null;
  let fence = false;
  const flush = (): void => {
    if (current !== null && current.trim() !== "") units.push(current.trim());
    current = null;
  };
  for (const raw of markdown.split("\n")) {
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

/** 7 runs of 4 configs in a mixed time sequence. The input sequence is not the time sequence. */
const MIXED: readonly LoadTestRun[] = [
  configRun("run-g", 6, 1, [0, 2], 160),
  configRun("run-a", 0, 0, [0], 121),
  configRun("run-d", 3, 0, [0], 118),
  configRun("run-b", 1, 1, [0, 2], 150),
  configRun("run-f", 5, 2, [0, 2, 4], 190),
  configRun("run-c", 2, 2, [0, 2, 4], 200),
  configRun("run-e", 4, 1, [0], 110),
];

describe("capacity report: results by config", () => {
  it("groups the runs by VAD workers and processors, and gives the minimum and n", () => {
    expect(HEADER_CONFIG).toBe("| VAD workers | Logical processors | Runs (n) | Run numbers | Result (calls) | Result of each run (calls) |");
    expect(configResultsOf(MIXED)).toEqual([
      { vadWorkers: 0, processors: 1, runNumbers: [1, 4], runResults: [121, 118], calls: 118 },
      { vadWorkers: 1, processors: 1, runNumbers: [5], runResults: [110], calls: 110 },
      { vadWorkers: 1, processors: 2, runNumbers: [2, 7], runResults: [150, 160], calls: 150 },
      { vadWorkers: 2, processors: 3, runNumbers: [3, 6], runResults: [200, 190], calls: 190 },
    ]);

    const text = renderCapacityReport(MIXED);
    const result = section(text, "## 4. Result");
    expect(result.filter((line) => line === HEADER_CONFIG)).toHaveLength(1);
    const rows = tableRows(result, HEADER_CONFIG);
    expect(rows).toEqual([
      ["0", "1", "2", "1, 4", "118", "121, 118"],
      ["1", "1", "1", "5", "110", "110"],
      ["1", "2", "2", "2, 7", "150", "150, 160"],
      ["2", "3", "2", "3, 6", "190", "200, 190"],
    ]);
    for (const row of rows) expect(row).toHaveLength(6);
    expect(result).toContain("The next table gives the result of each config.");
    expect(result).toContain("A config is the number of VAD workers and the number of logical processors of the core limit.");
    expect(result).toContain("The result of a config is the minimum of the results of its runs.");
    expect(result).toContain("The value n is the number of runs of the config.");
    // The table of the runs keeps its header and gives one row for each run.
    expect(tableRows(result, HEADER_RESULT)).toHaveLength(7);
    expect(renderCapacityReport([...MIXED].reverse())).toBe(text);
  });

  it("puts a run with no core limit in a config with none, sorted last", () => {
    const runs = [configRun("run-x", 0, 1, null, 300), configRun("run-y", 1, 1, [0], 100), configRun("run-z", 2, 0, [0], 90)];
    expect(configResultsOf(runs)).toEqual([
      { vadWorkers: 0, processors: 1, runNumbers: [3], runResults: [90], calls: 90 },
      { vadWorkers: 1, processors: 1, runNumbers: [2], runResults: [100], calls: 100 },
      { vadWorkers: 1, processors: null, runNumbers: [1], runResults: [300], calls: 300 },
    ]);
    const rows = tableRows(section(renderCapacityReport(runs), "## 4. Result"), HEADER_CONFIG);
    expect(rows).toEqual([
      ["0", "1", "1", "3", "90", "90"],
      ["1", "1", "1", "2", "100", "100"],
      ["1", "none", "1", "1", "300", "300"],
    ]);
  });

  it("the headline uses only the runs with 0 VAD workers", () => {
    const runs = [
      configRun("run-a", 0, 0, [0], 106),
      configRun("run-b", 1, 2, [0, 2, 4], 230),
      configRun("run-c", 2, 0, [0], 96),
      configRun("run-d", 3, 2, [0, 2, 4], 240),
    ];
    expect(headlineOf(runs)).toEqual({ kind: "one_core", calls: 96, runs: 2 });
    const lines = renderCapacityReport(runs).split("\n");
    expect(lines.filter((line) => line.startsWith("Result:"))).toEqual(["Result: 96 concurrent calls on one core (n = 2 runs)."]);
    expect(lines).toContain("This number is the minimum of the results of the runs with 0 VAD workers.");
    expect(lines).toContain("Each of these runs had a limit of one logical processor.");
  });

  it("claims no result for one core if no run has 0 VAD workers", () => {
    const noZero = [configRun("run-a", 0, 1, [0], 100), configRun("run-b", 1, 2, [0, 2, 4], 200)];
    expect(headlineOf(noZero)).toEqual({ kind: "no_one_core_claim" });
    const lines = renderCapacityReport(noZero).split("\n");
    expect(lines.filter((line) => line.startsWith("Result:"))).toEqual(["Result: no result for one core."]);
    expect(lines).toContain("This report claims no result for one core.");
    expect(lines).toContain("A run with 0 VAD workers had no limit of one logical processor, or no such run exists.");

    // A run with 0 VAD workers on 2 logical processors also gives no claim for one core.
    const wide = [configRun("run-a", 0, 0, [0], 100), configRun("run-b", 1, 0, [0, 2], 140)];
    expect(headlineOf(wide)).toEqual({ kind: "no_one_core_claim" });
    expect(headlineOf([])).toEqual({ kind: "no_measurement" });
  });

  it("writes the config line of each run", () => {
    const runs = [configRun("run-a", 0, 0, [0], 100), configRun("run-b", 1, 1, [0, 2], 120), configRun("run-c", 2, 2, null, 130)];
    const lines = renderCapacityReport(runs).split("\n");
    const expected = [
      "Config of this run: 0 VAD workers, one logical processor.",
      "Config of this run: 1 VAD worker, 2 logical processors.",
      "Config of this run: 2 VAD workers, no core limit.",
    ];
    expected.forEach((configLine, i) => {
      const heading = lineIndex(lines, `### Run ${i + 1}`);
      expect(lines[heading + 1]).toBe("");
      expect(lines[heading + 2]).toBe(configLine);
      expect(lines[heading + 3]).toBe("");
      expect(lines[heading + 4]).toBe(HEADER_FACTS);
      expect(lines.filter((line) => line === configLine)).toHaveLength(1);
    });
  });

  it("writes the Core limit cell and the Core limit fact for a list of processors", () => {
    const runs = [
      configRun("run-a", 0, 0, [0], 100),
      configRun("run-b", 1, 2, [0, 2, 4], 200),
      configRun("run-c", 2, 1, [0, 2], 150),
      configRun("run-d", 3, 1, null, 160),
    ];
    const text = renderCapacityReport(runs);
    const resultRows = tableRows(section(text, "## 4. Result"), HEADER_RESULT);
    expect(resultRows.map((row) => row[2])).toEqual(["one core", "3 logical processors", "2 logical processors", "none"]);
    expect(factValue(section(text, "### Run 2"), "Core limit")).toContain("logical processors 0, 2 and 4");
    expect(factValue(section(text, "### Run 1"), "Core limit")).toContain("logical processor 0");
    expect(factValue(section(text, "### Run 1"), "Core limit")).not.toContain("logical processors");
  });

  it("describes the options in section 3 and the new limits in section 6", () => {
    const text = renderCapacityReport(MIXED);
    const method = section(text, "## 3. Method").join("\n");
    for (const sentence of [
      "The option `--vad-workers` sets the variable `VAD_WORKERS` of the server process.",
      "With 0, the Silero inference runs on the main thread of the server.",
      "With 1 or more, the inference runs in that number of worker threads.",
      "Before the calls start, the script limits the server process to one logical processor, or to the logical processors of the option `--cpus`.",
    ]) {
      expect(method, sentence).toContain(sentence);
    }
    const limits = section(text, "## 6. Limits");
    for (const bullet of [
      "- The method does not measure real adapters or the memory growth in a long call.",
      "- The event-loop lag and the ELU are values of the main thread. They do not show the load of a VAD worker thread.",
      "- The CPU value is the sum of all threads of the server process. Thus it can be more than 100 % with VAD workers.",
      "- Two logical processors can be the two hardware threads of one core. The Core limit row of each run gives the indexes.",
    ]) {
      expect(limits.filter((line) => line === bullet), bullet).toHaveLength(1);
    }
    expect(text.split("\n").some((line) => line.includes("does not measure the Silero worker pool"))).toBe(false);
  });

  it("has no sentence of more than 25 words, no apostrophe and no forbidden word with pool runs", () => {
    const runs = [configRun("run-a", 0, 0, [0], 100), configRun("run-b", 1, 1, [0, 2], 120), configRun("run-c", 2, 2, null, 130)];
    const text = renderCapacityReport(runs);
    expect(sentencesOf(text).filter((sentence) => wordCount(sentence) > 25)).toEqual([]);
    expect(text).not.toMatch(/['\u2019]/);
    const plain = text.replace(/`[^`\n]*`/g, "CODE");
    for (const word of FORBIDDEN) expect(plain, word).not.toMatch(new RegExp(`\\b${word}\\b`, "i"));
    const spans = [...text.matchAll(/`([^`\n]+)`/g)].map((match) => (match[1] ?? "").trim());
    for (const span of spans.filter((value) => /^(pnpm|npx|node|vitest|eslint|tsc)(\s|$)/.test(value))) {
      expect(span).toBe("pnpm load-test --help");
    }
    expect(section(text, "## 4. Result").join("\n")).not.toContain("lower limit");
  });
});
