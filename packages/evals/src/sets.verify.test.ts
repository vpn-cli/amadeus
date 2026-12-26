import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FakeLlmAdapter } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGENT_TOOLS_GOLDEN_RESPONSES, AGENT_TOOLS_SCENARIOS_DIR } from "./agent-tools-golden.js";
import { CLI_EXIT_OK, CLI_EXIT_USAGE, CLI_USAGE, type CliIo, parseCliArgs, resolveRunPaths, runCli } from "./cli.js";
import type { RecordLive } from "./cli-shared.js";
import { DEFAULT_SCENARIOS_DIR } from "./loader.js";
import { DEFAULT_RECORDINGS_DIR } from "./replay/recording-store.js";
import { DEFAULT_BASELINE_FILE } from "./report/baseline.js";
import { DEFAULT_REPORT_FILE } from "./report/format-report.js";
import { AGENT_TOOLS_SET, CONVERSATION_SET, EVAL_SETS, findEvalSet, takeSetOption } from "./sets.js";

// Locked test of the verifier (run 20261226-0625-toolevals, subtask S5). Do not change it.
// The named sets and the option --set. Each path option of a command points to a temp folder, and
// the record test gives io.recordLive with a scripted FakeLlmAdapter and a dummy key in io.env.
// No test sends a request to a provider, and no test writes a file in the repo.

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const REPO_DIR = path.resolve(PACKAGE_DIR, "..", "..");

const NO_TIMER = {
  schedule: (): (() => void) => {
    throw new Error("The scripted LLM must not use a timer");
  },
};

function relativeTo(base: string, target: string): string {
  return path.relative(base, target).split(path.sep).join("/");
}

interface Run {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "amadeus-sets-verify-"));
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

describe("the eval sets (locked)", () => {
  it("has the sets conversation and agent-tools with their paths", () => {
    expect(EVAL_SETS.map((set) => set.name)).toEqual(["conversation", "agent-tools"]);
    expect(CONVERSATION_SET.name).toBe("conversation");
    expect(CONVERSATION_SET.scenariosDir).toBe(DEFAULT_SCENARIOS_DIR);
    expect(CONVERSATION_SET.recordingsDir).toBe(DEFAULT_RECORDINGS_DIR);
    expect(CONVERSATION_SET.baselineFile).toBe(DEFAULT_BASELINE_FILE);
    expect(CONVERSATION_SET.reportFile).toBe(DEFAULT_REPORT_FILE);

    expect(AGENT_TOOLS_SET.name).toBe("agent-tools");
    expect(relativeTo(PACKAGE_DIR, AGENT_TOOLS_SET.scenariosDir)).toBe("agent-tools/scenarios");
    expect(relativeTo(PACKAGE_DIR, AGENT_TOOLS_SET.recordingsDir)).toBe("agent-tools/recordings");
    expect(relativeTo(PACKAGE_DIR, AGENT_TOOLS_SET.baselineFile)).toBe("agent-tools/baseline.json");
    expect(relativeTo(REPO_DIR, AGENT_TOOLS_SET.reportFile)).toBe("docs/eval-report-agent-tools.md");
    expect(path.resolve(AGENT_TOOLS_SET.scenariosDir)).toBe(path.resolve(AGENT_TOOLS_SCENARIOS_DIR));
    for (const set of EVAL_SETS) {
      expect(path.isAbsolute(set.scenariosDir)).toBe(true);
      expect(path.isAbsolute(set.recordingsDir)).toBe(true);
      expect(path.isAbsolute(set.baselineFile)).toBe(true);
      expect(path.isAbsolute(set.reportFile)).toBe(true);
    }
  });

  it("finds a set by its name", () => {
    expect(findEvalSet("agent-tools")).toBe(AGENT_TOOLS_SET);
    expect(findEvalSet("conversation")).toBe(CONVERSATION_SET);
    expect(findEvalSet("nope")).toBeNull();
  });

  it("takes the option --set out of the arguments", () => {
    expect(takeSetOption(["run", "--report"])).toEqual({ set: null, problem: null, rest: ["run", "--report"] });

    const taken = takeSetOption(["list", "--set=agent-tools"]);
    expect(taken.set).toBe(AGENT_TOOLS_SET);
    expect(taken.problem).toBeNull();
    expect(taken.rest).toEqual(["list"]);

    expect(takeSetOption(["run", "--set=conversation", "--set=agent-tools"]).set).toBe(AGENT_TOOLS_SET);
    expect(takeSetOption(["run", "--set="]).problem).toBe("The --set option needs a name.");
    expect(takeSetOption(["run", "--set=nope"]).problem).toBe(
      'Unknown set "nope". The sets are: conversation, agent-tools.',
    );
  });

  it("gives the paths of the set to the run command, and each path option has priority", () => {
    const cwd = dir;
    const plain = resolveRunPaths(parseCliArgs(["run"]), cwd, AGENT_TOOLS_SET);
    expect(plain.scenariosDir).toBe(AGENT_TOOLS_SET.scenariosDir);
    expect(plain.recordingsDir).toBe(AGENT_TOOLS_SET.recordingsDir);
    expect(plain.baselineFile).toBe(AGENT_TOOLS_SET.baselineFile);
    expect(plain.reportFile).toBeNull();
    expect(relativeTo(PACKAGE_DIR, plain.judgeRecordingsDir)).toBe("agent-tools/judge-recordings");

    expect(resolveRunPaths(parseCliArgs(["run", "--report"]), cwd, AGENT_TOOLS_SET).reportFile).toBe(
      AGENT_TOOLS_SET.reportFile,
    );

    const given = resolveRunPaths(
      parseCliArgs(["run", "--dir=s", "--recordings=r/rec", "--baseline=b.json", "--report=out.md"]),
      cwd,
      AGENT_TOOLS_SET,
    );
    expect(given.scenariosDir).toBe(path.resolve(cwd, "s"));
    expect(given.recordingsDir).toBe(path.resolve(cwd, "r/rec"));
    expect(given.baselineFile).toBe(path.resolve(cwd, "b.json"));
    expect(given.reportFile).toBe(path.resolve(cwd, "out.md"));
    expect(given.judgeRecordingsDir).toBe(path.join(path.resolve(cwd, "r"), "judge-recordings"));
  });
});

describe("the option --set of the command line (locked)", () => {
  it.each([
    [["list", "--set=nope"]],
    [["run", "--set="]],
    [["judge", "--set=agent-tools"]],
    [["record", "--caller", "--set=agent-tools"]],
  ])("gives exit code 2 for %j", async (argv) => {
    const run = await cli(argv);
    expect(run.code).toBe(CLI_EXIT_USAGE);
  });

  it("names the option in the usage text", () => {
    expect(CLI_USAGE).toContain("--set=<name>");
    expect(CLI_USAGE).toContain("agent-tools");
  });

  it("lists the 17 scenarios of the set", async () => {
    const run = await cli(["list", "--set=agent-tools"]);
    expect(run.code).toBe(CLI_EXIT_OK);
    const lines = run.stdout.filter((line) => line.trim() !== "");
    expect(lines.at(-1)).toBe("Scenarios: 17. Turns: 30. Checks: 87.");
  });

  it("prints the record plan of the set with no request", async () => {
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
  });

  it("records the set with a scripted LLM, then runs it with a baseline and a report", async () => {
    const recordings = path.join(dir, "recordings");
    const live: RecordLive = {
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

    const record = await cli(["record", "--set=agent-tools", `--recordings=${recordings}`, "--live"], {
      env: { GROQ_API_KEY_2: "test-key" },
      now: () => new Date("2026-12-26T09:00:00.000Z"),
      sleep: async () => {},
      recordLive: live,
    });
    expect(record.code).toBe(CLI_EXIT_OK);
    expect(record.stdout).toContain("Scenarios of this run: 17 of 17");
    expect(record.stdout).toContain("Scenarios that stay for the next day: 0");
    expect(record.stdout.filter((line) => line.startsWith("Wrote the recording: "))).toHaveLength(17);

    const report = path.join(dir, "report.md");
    const run = await cli([
      "run",
      "--set=agent-tools",
      `--recordings=${recordings}`,
      `--baseline=${path.join(dir, "baseline.json")}`,
      "--update-baseline",
      `--report=${report}`,
    ]);
    expect(run.code).toBe(CLI_EXIT_OK);
    expect(run.stdout).toContain("Scenarios: 17. pass: 17, fail: 0, problem: 0, bad recording: 0, not recorded: 0.");
    expect(run.stdout).toContain("Checks: 87 of 87 (100.0%) pass.");
    expect(run.stdout).toContain("Tool selection: 29 of 29 turns with a tool check are correct (100.0%, n = 29 turns).");
    expect((await readFile(report, "utf8")).split("\n")[0]).toBe("# Eval report: set agent-tools");
  }, 180_000);
});
