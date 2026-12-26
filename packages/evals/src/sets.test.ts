import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AGENT_TOOLS_SCENARIOS_DIR } from "./agent-tools-golden.js";
import { parseCliArgs } from "./cli.js";
import { DEFAULT_SCENARIOS_DIR } from "./loader.js";
import { DEFAULT_RECORDINGS_DIR } from "./replay/recording-store.js";
import { DEFAULT_BASELINE_FILE } from "./report/baseline.js";
import { DEFAULT_REPORT_FILE } from "./report/format-report.js";
import { AGENT_TOOLS_SET, CONVERSATION_SET, EVAL_SETS, findEvalSet, takeSetOption } from "./sets.js";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const REPO_DIR = path.resolve(PACKAGE_DIR, "..", "..");

function relativeTo(base: string, target: string): string {
  return path.relative(base, target).split(path.sep).join("/");
}

describe("EVAL_SETS", () => {
  it("has the sets conversation and agent-tools, in the sequence of the CI gate", () => {
    expect(EVAL_SETS.map((set) => set.name)).toEqual(["conversation", "agent-tools"]);
    expect(EVAL_SETS).toEqual([CONVERSATION_SET, AGENT_TOOLS_SET]);
  });

  it("gives the default paths of the commands to the conversation set", () => {
    expect(CONVERSATION_SET).toEqual({
      name: "conversation",
      scenariosDir: DEFAULT_SCENARIOS_DIR,
      recordingsDir: DEFAULT_RECORDINGS_DIR,
      baselineFile: DEFAULT_BASELINE_FILE,
      reportFile: DEFAULT_REPORT_FILE,
    });
  });

  it("gives the agent-tools set its own folders, baseline file and report file", () => {
    expect(relativeTo(PACKAGE_DIR, AGENT_TOOLS_SET.scenariosDir)).toBe("agent-tools/scenarios");
    expect(relativeTo(PACKAGE_DIR, AGENT_TOOLS_SET.recordingsDir)).toBe("agent-tools/recordings");
    expect(relativeTo(PACKAGE_DIR, AGENT_TOOLS_SET.baselineFile)).toBe("agent-tools/baseline.json");
    expect(relativeTo(REPO_DIR, AGENT_TOOLS_SET.reportFile)).toBe("docs/eval-report-agent-tools.md");
    expect(path.resolve(AGENT_TOOLS_SET.scenariosDir)).toBe(path.resolve(AGENT_TOOLS_SCENARIOS_DIR));
  });

  it("gives each set paths that no other set uses", () => {
    const paths = EVAL_SETS.flatMap((set) => [set.scenariosDir, set.recordingsDir, set.baselineFile, set.reportFile]);
    expect(new Set(paths.map((entry) => path.resolve(entry))).size).toBe(paths.length);
  });
});

describe("findEvalSet", () => {
  it.each([
    ["conversation", CONVERSATION_SET],
    ["agent-tools", AGENT_TOOLS_SET],
    ["Agent-Tools", null],
    ["", null],
    ["nope", null],
  ] as const)("gives the set of the name %j", (name, expected) => {
    expect(findEvalSet(name)).toBe(expected);
  });
});

describe("takeSetOption", () => {
  it.each([
    {
      name: "no option",
      argv: ["run", "--report"],
      set: null,
      problem: null,
      rest: ["run", "--report"],
    },
    {
      name: "the agent-tools set",
      argv: ["--set=agent-tools", "list", "--dir=x"],
      set: AGENT_TOOLS_SET,
      problem: null,
      rest: ["list", "--dir=x"],
    },
    {
      name: "the conversation set",
      argv: ["run", "--set=conversation"],
      set: CONVERSATION_SET,
      problem: null,
      rest: ["run"],
    },
    {
      name: "2 options: the last value counts",
      argv: ["run", "--set=agent-tools", "--report", "--set=conversation"],
      set: CONVERSATION_SET,
      problem: null,
      rest: ["run", "--report"],
    },
    {
      name: "an empty name",
      argv: ["run", "--set="],
      set: null,
      problem: "The --set option needs a name.",
      rest: ["run"],
    },
    {
      name: "an unknown name",
      argv: ["list", "--set=nope"],
      set: null,
      problem: 'Unknown set "nope". The sets are: conversation, agent-tools.',
      rest: ["list"],
    },
    {
      name: "an unknown name before a known name: the first problem stays",
      argv: ["list", "--set=nope", "--set=agent-tools"],
      set: null,
      problem: 'Unknown set "nope". The sets are: conversation, agent-tools.',
      rest: ["list"],
    },
    {
      name: "the option with no equals sign stays in rest",
      argv: ["list", "--set"],
      set: null,
      problem: null,
      rest: ["list", "--set"],
    },
  ])("$name", ({ argv, set, problem, rest }) => {
    expect(takeSetOption(argv)).toEqual({ set, problem, rest });
  });

  it("does not change ParsedArgs: the rest of the arguments parses as with no --set", () => {
    const argv = ["run", "--recordings=r", "--report"];
    expect(parseCliArgs(takeSetOption([...argv, "--set=agent-tools"]).rest)).toEqual(parseCliArgs(argv));
  });
});
