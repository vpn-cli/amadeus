import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLI_EXIT_GATE_FAILED, CLI_EXIT_OK, CLI_EXIT_USAGE, type CliIo, runCli, takeJudgeProviderOption } from "./cli.js";
import { judgeOutput, scriptedJudge } from "./judge/testing.js";
import { copySeedScenarios, GOOD_RESPONSES, recordToDir } from "./report/testing.js";

/**
 * Locked test of run 20261228-1940-crfix, subtask S3. The run command takes --judge-provider. The
 * baseline records the judge of its verdicts, and a run with another judge does not compare the
 * verdicts: it prints 1 line and exits 3. The judges are scripted (the pattern of
 * judge/cli-judge.local.test.ts): no key, no network.
 */

const NOW = "2026-12-28T10:00:00.000Z";
const LOCAL_MODEL = "qwen3-4b-instruct-2507";
const GROQ_MODEL = "openai/gpt-oss-120b";
const OTHER_GROQ_MODEL = "openai/gpt-oss-20b";
const TIMEOUT_MS = 60_000;
const MISMATCH_LINE = `- The judge of this run is provider local, model ${LOCAL_MODEL}, but the judge of the baseline is provider groq, model ${GROQ_MODEL}. The gate did not compare the faithfulness verdicts.`;
const GROQ_JUDGE_LINE = `  "judge": { "provider": "groq", "model": "${GROQ_MODEL}" },`;
const LOCAL_JUDGE_LINE = `  "judge": { "provider": "local", "model": "${LOCAL_MODEL}" },`;

interface CliRun {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

let root: string;
let scenarioArgs: string[];
let groqBaseline: string;
let localJudgeDir: string;

function scripted(model: string, verdict: "faithful" | "not_faithful"): LlmAdapter {
  return scriptedJudge(() => judgeOutput(verdict), model);
}

async function cli(argv: readonly string[], extra: Partial<CliIo> = {}): Promise<CliRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(argv, {
    stdout: (text) => stdout.push(...text.split("\n")),
    stderr: (text) => stderr.push(...text.split("\n")),
    cwd: root,
    env: { GROQ_API_KEY_2: "test-key", LOCAL_LLM_BASE_URL: "http://127.0.0.1:8081/v1" },
    now: () => new Date(NOW),
    sleep: async () => {},
    createJudgeAdapter: ({ config }) => scripted(config.model, "faithful"),
    createLocalJudgeAdapter: ({ config }) => scripted(config.model, "faithful"),
    ...extra,
  });
  return { code, stdout, stderr };
}

const localOptions = (): string[] => ["--judge-provider=local", `--judge-model=${LOCAL_MODEL}`, `--judge-recordings=${localJudgeDir}`];
const comparisonLines = (run: CliRun): string[] =>
  run.stdout.filter((line) => line.includes("is not faithful now") || line.includes("is faithful now") || line.includes("is not judged now"));
/** The output lines that name both providers as words, for example the mismatch line. */
const linesWithBothProviders = (run: CliRun): string[] =>
  [...run.stdout, ...run.stderr].filter((line) => /\bgroq\b/i.test(line) && /\blocal\b/i.test(line));

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "amadeus-evals-cli-run-judge-provider-"));
  const scenariosDir = await copySeedScenarios(path.join(root, "scenarios"));
  const recordingsDir = path.join(root, "recordings");
  await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
  scenarioArgs = [`--dir=${scenariosDir}`, `--recordings=${recordingsDir}`];
  groqBaseline = path.join(root, "baseline-groq.json");
  localJudgeDir = path.join(root, "judge-recordings-local");

  // A groq judge run (the default judge recording folder beside the recordings), then its baseline.
  const groqJudge = await cli(["judge", ...scenarioArgs, "--live", "--remaining=1000"]);
  if (groqJudge.code !== CLI_EXIT_OK) {
    throw new Error(`The groq judge run failed: ${[...groqJudge.stdout, ...groqJudge.stderr].join(" | ")}`);
  }
  const update = await cli(["run", ...scenarioArgs, "--update-baseline", `--baseline=${groqBaseline}`]);
  if (update.code !== CLI_EXIT_OK) {
    throw new Error(`The groq baseline update failed: ${[...update.stdout, ...update.stderr].join(" | ")}`);
  }
  // A local judge run into its own folder, with not_faithful verdicts.
  const localJudge = await cli(["judge", ...scenarioArgs, ...localOptions(), "--live"], {
    createLocalJudgeAdapter: ({ config }) => scripted(config.model, "not_faithful"),
  });
  if (localJudge.code !== CLI_EXIT_OK) {
    throw new Error(`The local judge run failed: ${[...localJudge.stdout, ...localJudge.stderr].join(" | ")}`);
  }
}, TIMEOUT_MS);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("takeJudgeProviderOption", () => {
  it("takes each --judge-provider argument out, and the last value counts", () => {
    expect(takeJudgeProviderOption(["run", "--dir=x"])).toEqual({ judgeProvider: "groq", problem: null, rest: ["run", "--dir=x"] });
    expect(takeJudgeProviderOption(["run", "--judge-provider=local", "--dir=x"])).toEqual({
      judgeProvider: "local",
      problem: null,
      rest: ["run", "--dir=x"],
    });
    expect(takeJudgeProviderOption(["run", "--judge-provider=local", "--judge-provider=groq"])).toEqual({
      judgeProvider: "groq",
      problem: null,
      rest: ["run"],
    });
  });

  it("gives a problem for a value that is not groq or local", () => {
    for (const value of ["openai", "", "Local"]) {
      expect(takeJudgeProviderOption(["run", `--judge-provider=${value}`]).problem, value).toBe(
        "The --judge-provider option needs groq or local.",
      );
    }
  });
});

describe("run --judge-provider", () => {
  it("the groq baseline records the judge provider and the judge model", async () => {
    expect((await readFile(groqBaseline, "utf8")).split("\n")).toContain(GROQ_JUDGE_LINE);
  });

  it(
    "a local judge run against the groq baseline exits 3 with exactly 1 mismatch line and no comparison line",
    async () => {
      const before = await readFile(groqBaseline, "utf8");
      const result = await cli(["run", ...scenarioArgs, ...localOptions(), `--baseline=${groqBaseline}`]);

      expect(result.code).toBe(CLI_EXIT_GATE_FAILED);
      expect(result.stdout.filter((line) => line === MISMATCH_LINE)).toHaveLength(1);
      expect(result.stdout.filter((line) => line.includes("The judge of this run is provider"))).toEqual([MISMATCH_LINE]);
      expect(linesWithBothProviders(result)).toEqual([MISMATCH_LINE]);
      expect(comparisonLines(result)).toEqual([]);
      expect(result.stdout).toContain("Gate: fail.");
      expect(await readFile(groqBaseline, "utf8")).toBe(before);
    },
    TIMEOUT_MS,
  );

  it(
    "a groq run with another judge model against the groq baseline exits 3 with exactly 1 mismatch line and no comparison line",
    async () => {
      const result = await cli(["run", ...scenarioArgs, `--judge-model=${OTHER_GROQ_MODEL}`, `--baseline=${groqBaseline}`]);

      expect(result.code).toBe(CLI_EXIT_GATE_FAILED);
      expect(result.stdout.filter((line) => line.includes("The judge of this run is provider"))).toEqual([
        `- The judge of this run is provider groq, model ${OTHER_GROQ_MODEL}, but the judge of the baseline is provider groq, model ${GROQ_MODEL}. The gate did not compare the faithfulness verdicts.`,
      ]);
      expect(comparisonLines(result)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    "the default and the explicit groq provider with the groq judge recordings pass against the groq baseline",
    async () => {
      for (const extra of [[], ["--judge-provider=groq"]]) {
        const result = await cli(["run", ...scenarioArgs, ...extra, `--baseline=${groqBaseline}`]);
        expect(result.code, extra.join(" ")).toBe(CLI_EXIT_OK);
        expect(result.stdout).toContain("Gate: pass.");
        expect(result.stdout.filter((line) => line.includes("The judge of this run is provider"))).toEqual([]);
        expect(linesWithBothProviders(result)).toEqual([]);
      }
    },
    TIMEOUT_MS,
  );

  it(
    "the provider local with the groq judge recordings judges no turn, and the option is accepted",
    async () => {
      const result = await cli(["run", ...scenarioArgs, "--judge-provider=local", `--judge-model=${GROQ_MODEL}`, `--baseline=${groqBaseline}`]);
      expect(result.code).not.toBe(CLI_EXIT_USAGE);
      const line = result.stdout.find((text) => text.startsWith("Faithfulness:"));
      expect(line?.startsWith("Faithfulness: 0 of 0")).toBe(true);
      expect(line?.endsWith("Not judged: 3.")).toBe(true);
    },
    TIMEOUT_MS,
  );

  it(
    "--update-baseline with the local judge writes the local judge, and the same run then passes",
    async () => {
      const localBaseline = path.join(root, "baseline-local.json");
      const update = await cli(["run", ...scenarioArgs, ...localOptions(), "--update-baseline", `--baseline=${localBaseline}`]);
      expect(update.code).toBe(CLI_EXIT_OK);
      expect(update.stdout).toContain(`Wrote the baseline: ${localBaseline}`);
      expect((await readFile(localBaseline, "utf8")).split("\n")).toContain(LOCAL_JUDGE_LINE);
      const line = update.stdout.find((text) => text.startsWith("Faithfulness:"));
      expect(line?.endsWith("Not judged: 0.")).toBe(true);

      const again = await cli(["run", ...scenarioArgs, ...localOptions(), `--baseline=${localBaseline}`]);
      expect(again.code).toBe(CLI_EXIT_OK);
      expect(again.stdout).toContain("Gate: pass.");
      expect(again.stdout.filter((text) => text.includes("The judge of this run is provider"))).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it("a provider value that is not groq or local gives exit 2", async () => {
    const result = await cli(["run", ...scenarioArgs, "--judge-provider=openai"]);
    expect(result.code).toBe(CLI_EXIT_USAGE);
    expect(result.stderr.join("\n").startsWith("The --judge-provider option needs groq or local.")).toBe(true);
  });

  it("the provider local with no --judge-model gives exit 2", async () => {
    const result = await cli(["run", ...scenarioArgs, "--judge-provider=local"]);
    expect(result.code).toBe(CLI_EXIT_USAGE);
    expect(
      result.stderr.join("\n").startsWith("The --judge-provider=local option needs the --judge-model=<model> option."),
    ).toBe(true);
  });

  it("the list command does not take the option", async () => {
    const result = await cli(["list", `--dir=${path.join(root, "scenarios")}`, "--judge-provider=local"]);
    expect(result.code).toBe(CLI_EXIT_USAGE);
    expect(result.stderr.join("\n").startsWith('Unknown option "--judge-provider=local".')).toBe(true);
  });
});
