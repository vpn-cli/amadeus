import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLI_EXIT_GATE_FAILED, CLI_EXIT_OK, runCli } from "./cli.js";
import { judgeOutput, scriptedJudge } from "./judge/testing.js";
import { copySeedScenarios, GOOD_RESPONSES, recordToDir } from "./report/testing.js";

/**
 * `run --update-baseline` does not remove the faithfulness verdicts of the old baseline if the run
 * has no verdict, and it tells if it replaced an old baseline file that is not valid. The judge is
 * scripted: no key, no network.
 */

const GROQ_MODEL = "openai/gpt-oss-120b";
const TIMEOUT_MS = 60_000;
const REFUSAL_LINE =
  "The baseline has faithfulness verdicts, but this run has no verdict. The command did not change the baseline and did not write the report.";
const NOT_VALID_NOTICE =
  "The old baseline file was not valid. The command replaced it, and did not compare its graded caller entries or its faithfulness verdicts with this run.";

interface CliRun {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

let root: string;
let scenarioArgs: string[];
let judgedBaseline: string;

async function cli(argv: readonly string[]): Promise<CliRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(argv, {
    stdout: (text) => stdout.push(...text.split("\n")),
    stderr: (text) => stderr.push(...text.split("\n")),
    cwd: root,
    env: { GROQ_API_KEY_2: "test-key" },
    now: () => new Date("2026-12-28T10:00:00.000Z"),
    sleep: async () => {},
    createJudgeAdapter: ({ config }) => scriptedJudge(() => judgeOutput("faithful"), config.model),
  });
  return { code, stdout, stderr };
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "amadeus-evals-cli-run-update-evidence-"));
  const scenariosDir = await copySeedScenarios(path.join(root, "scenarios"));
  const recordingsDir = path.join(root, "recordings");
  await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
  scenarioArgs = [`--dir=${scenariosDir}`, `--recordings=${recordingsDir}`];
  judgedBaseline = path.join(root, "baseline-judged.json");

  const judge = await cli(["judge", ...scenarioArgs, "--live", "--remaining=1000"]);
  const update = await cli(["run", ...scenarioArgs, "--update-baseline", `--baseline=${judgedBaseline}`]);
  if (judge.code !== CLI_EXIT_OK || update.code !== CLI_EXIT_OK) {
    throw new Error(`The baseline with verdicts failed: ${[...judge.stderr, ...update.stderr].join(" | ")}`);
  }
}, TIMEOUT_MS);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("run --update-baseline and the evidence of the old baseline", () => {
  it("the old baseline of these tests has verdicts", async () => {
    expect(await readFile(judgedBaseline, "utf8")).toContain('"faithfulness": "faithful",');
  });

  it.each([
    ["the judge recordings are of a different provider", ["--judge-provider=local", `--judge-model=${GROQ_MODEL}`]],
    ["the judge recordings are absent", ["--judge-recordings=no-such-directory"]],
  ])(
    "exits 3 and writes no file if %s",
    async (_name, judgeArgs) => {
      const before = await readFile(judgedBaseline, "utf8");

      const result = await cli([
        "run",
        ...scenarioArgs,
        ...judgeArgs,
        "--update-baseline",
        `--baseline=${judgedBaseline}`,
        "--report=refused.md",
      ]);

      expect(result.code).toBe(CLI_EXIT_GATE_FAILED);
      expect(result.stderr).toEqual([REFUSAL_LINE]);
      expect(result.stdout.filter((line) => line.startsWith("Wrote "))).toEqual([]);
      expect(await readFile(judgedBaseline, "utf8")).toBe(before);
      expect(await exists(path.join(root, "refused.md"))).toBe(false);
    },
    TIMEOUT_MS,
  );

  it(
    "writes the baseline again if the run has verdicts",
    async () => {
      const file = path.join(root, "baseline-again.json");
      await copyFile(judgedBaseline, file);

      const result = await cli(["run", ...scenarioArgs, "--update-baseline", `--baseline=${file}`]);

      expect(result.code).toBe(CLI_EXIT_OK);
      expect(result.stdout).not.toContain(NOT_VALID_NOTICE);
      expect(await readFile(file, "utf8")).toBe(await readFile(judgedBaseline, "utf8"));
    },
    TIMEOUT_MS,
  );

  it(
    "tells that it replaced an old baseline file that is not valid",
    async () => {
      const file = path.join(root, "baseline-not-valid.json");
      await writeFile(file, "{ not json", "utf8");

      const result = await cli(["run", ...scenarioArgs, "--update-baseline", `--baseline=${file}`]);

      expect(result.code).toBe(CLI_EXIT_OK);
      expect(result.stdout.filter((line) => line === NOT_VALID_NOTICE)).toHaveLength(1);
      expect(await readFile(file, "utf8")).toBe(await readFile(judgedBaseline, "utf8"));
    },
    TIMEOUT_MS,
  );
});
