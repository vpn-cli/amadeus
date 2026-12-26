import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FakeLlmAdapter } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGENT_TOOLS_GOLDEN_RESPONSES } from "./agent-tools-golden.js";
import {
  CLI_EXIT_OK,
  CLI_EXIT_RECORDING_PROBLEM,
  CLI_EXIT_USAGE,
  CLI_USAGE,
  type CliIo,
  resolveRunPaths,
  parseCliArgs,
  runCli,
} from "./cli.js";
import type { RecordLive } from "./cli-shared.js";
import { DEFAULT_JUDGE_RECORDINGS_DIR } from "./judge/judge-suite.js";
import { CONVERSATION_SET } from "./sets.js";

// The option --set=<name> of the commands list, run and record. Each test gives the recording,
// baseline and report paths in a temp folder, because the default paths of a set are in the repo.
// The record test gives io.recordLive with a scripted FakeLlmAdapter and a dummy key in io.env, so
// no test sends a request to a provider.

const NO_TIMER = {
  schedule: (): (() => void) => {
    throw new Error("The scripted LLM must not use a timer");
  },
};

interface Run {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "amadeus-cli-set-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function cli(argv: readonly string[], extra: Partial<CliIo> = {}): Promise<Run> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: CliIo = {
    stdout: (text) => stdout.push(...text.split("\n")),
    stderr: (text) => stderr.push(...text.split("\n")),
    cwd: dir,
    ...extra,
  };
  const code = await runCli(argv, io);
  return { code, stdout, stderr };
}

/** The live parts of a record run with the scripted golden responses of the agent-tools set. */
function scriptedLive(): RecordLive {
  return {
    pacing: "virtual",
    readRemainingRequests: async () => 100,
    createAdapters: (input) =>
      DEFAULT_SESSION_CONFIG.llmModels.map(
        (entry, index) =>
          new FakeLlmAdapter({
            scheduler: NO_TIMER,
            defaultLatencyMs: 0,
            model: entry.model,
            responses: index === 0 ? (AGENT_TOOLS_GOLDEN_RESPONSES[input.scenarioId] ?? []) : [],
          }),
      ),
    close: async () => {},
  };
}

describe("the option --set of the command line", () => {
  it.each([
    { argv: ["list", "--set=nope"], problem: 'Unknown set "nope". The sets are: conversation, agent-tools.' },
    { argv: ["run", "--set="], problem: "The --set option needs a name." },
    { argv: ["record", "--set=nope"], problem: 'Unknown set "nope". The sets are: conversation, agent-tools.' },
  ])("gives exit code 2 and the problem for $argv", async ({ argv, problem }) => {
    const run = await cli(argv);
    expect(run.code).toBe(CLI_EXIT_USAGE);
    expect(run.stdout).toEqual([]);
    expect(run.stderr.join("\n")).toBe(`${problem}\n\n${CLI_USAGE}`);
  });

  it.each([[["judge", "--set=agent-tools"]], [["record", "--caller", "--set=agent-tools"]]])(
    "gives exit code 2 for %j: the commands judge and record --caller do not take --set",
    async (argv) => {
      const run = await cli(argv);
      expect(run.code).toBe(CLI_EXIT_USAGE);
      expect(run.stderr.join("\n")).toContain('Unknown option "--set=agent-tools".');
    },
  );

  it("names the option and the 2 sets in the usage text", () => {
    expect(CLI_USAGE).toContain("--set=<name>");
    expect(CLI_USAGE).toContain("conversation");
    expect(CLI_USAGE).toContain("agent-tools");
  });

  it("lists the scenarios of the set; --dir has priority over the set", async () => {
    const set = await cli(["list", "--set=agent-tools"]);
    expect(set.code).toBe(CLI_EXIT_OK);
    expect(set.stdout.at(-1)).toBe("Scenarios: 17. Turns: 30. Checks: 87.");
    expect(set.stdout.some((line) => line.startsWith("cancel-answer-no "))).toBe(true);

    const conversation = await cli(["list", "--set=conversation"]);
    const plain = await cli(["list"]);
    expect(conversation).toEqual(plain);

    const dirFirst = await cli(["list", "--set=agent-tools", `--dir=${CONVERSATION_SET.scenariosDir}`]);
    expect(dirFirst).toEqual(plain);
  });

  it("gives the judge and caller recording directories of the conversation set the default paths", () => {
    const paths = resolveRunPaths(parseCliArgs(["run"]), dir, CONVERSATION_SET);
    expect(paths).toEqual(resolveRunPaths(parseCliArgs(["run"]), dir));
    expect(paths.judgeRecordingsDir).toBe(DEFAULT_JUDGE_RECORDINGS_DIR);
  });

  it("prints the record plan of the set with no request, and writes no file", async () => {
    const recordings = path.join(dir, "recordings");
    const run = await cli(["record", "--set=agent-tools", `--recordings=${recordings}`]);
    expect(run.code).toBe(CLI_EXIT_OK);
    for (const line of [
      "Scenarios with no valid recording: 17 of 17",
      "Planned requests: 58",
      "Necessary remaining requests (planned + 10% + 1): 65",
      "Maximum of planned requests in one day for each model: 90",
      "No request was sent. A live run needs the option --live.",
    ]) {
      expect(run.stdout).toContain(line);
    }
    expect(await readdir(dir)).toEqual([]);
  });

  it("runs the set with no recording: exit code 4, and each scenario is not recorded", async () => {
    const run = await cli([
      "run",
      "--set=agent-tools",
      `--recordings=${path.join(dir, "recordings")}`,
      `--baseline=${path.join(dir, "baseline.json")}`,
    ]);
    expect(run.code).toBe(CLI_EXIT_RECORDING_PROBLEM);
    expect(run.stdout).toContain("Scenarios: 17. pass: 0, fail: 0, problem: 0, bad recording: 0, not recorded: 17.");
    expect(run.stdout).toContain("Scenarios in the tool counts: 0 of 17.");
    expect(await readdir(dir)).toEqual([]);
  });

  it("records the set with a scripted FakeLlmAdapter, then runs it with a baseline and a report", async () => {
    const recordings = path.join(dir, "recordings");
    const record = await cli(["record", "--set=agent-tools", `--recordings=${recordings}`, "--live"], {
      env: { GROQ_API_KEY_2: "test-key" },
      now: () => new Date("2026-12-26T09:00:00.000Z"),
      sleep: async () => {},
      recordLive: scriptedLive(),
    });
    expect(record.stderr).toEqual([]);
    expect(record.code).toBe(CLI_EXIT_OK);
    expect(record.stdout).toContain("Scenarios of this run: 17 of 17");
    expect(record.stdout).toContain("Scenarios that stay for the next day: 0");
    const wrote = record.stdout.filter((line) => line.startsWith("Wrote the recording: "));
    expect(wrote).toHaveLength(17);
    for (const line of wrote) {
      expect(line.slice("Wrote the recording: ".length).startsWith(recordings)).toBe(true);
    }

    const baseline = path.join(dir, "baseline.json");
    const report = path.join(dir, "report.md");
    const run = await cli([
      "run",
      "--set=agent-tools",
      `--recordings=${recordings}`,
      `--baseline=${baseline}`,
      "--update-baseline",
      `--report=${report}`,
    ]);
    expect(run.code).toBe(CLI_EXIT_OK);
    expect(run.stdout).toContain("Scenarios: 17. pass: 17, fail: 0, problem: 0, bad recording: 0, not recorded: 0.");
    expect(run.stdout).toContain("Checks: 87 of 87 (100.0%) pass.");
    expect(run.stdout).toContain("Tool selection: 29 of 29 turns with a tool check are correct (100.0%, n = 29 turns).");
    expect(run.stdout).toContain(`Wrote the baseline: ${baseline}`);
    expect(run.stdout).toContain(`Wrote the report: ${report}`);
    const reportLines = (await readFile(report, "utf8")).split("\n");
    expect(reportLines[0]).toBe("# Eval report: set agent-tools");
    expect(reportLines.join("\n")).toContain("pnpm eval run --set=agent-tools --report");

    // The run with the new baseline passes the gate.
    const gate = await cli(["run", "--set=agent-tools", `--recordings=${recordings}`, `--baseline=${baseline}`]);
    expect(gate.code).toBe(CLI_EXIT_OK);
    expect(gate.stdout).toContain("Gate: pass.");
  }, 180_000);
});
