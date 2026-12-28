import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CliIo, runCli } from "../cli.js";
import { readRecording } from "../replay/recording-store.js";
import { runSuite, type SuiteSummary } from "../report/run-suite.js";
import { copySeedScenarios, GOOD_RESPONSES, recordToDir } from "../report/testing.js";
import { DEFAULT_JUDGE_MODEL, type JudgeConfig, resolveJudgeConfig } from "./config.js";
import { planJudge, recordJudge } from "./judge-record.js";
import { judgeRecordingFileFor } from "./judge-suite.js";
import { judgeOutput, scriptedJudge } from "./testing.js";

/**
 * Locked test of run 20261228-1940-crfix, subtask S2. A live judge run reuses a recorded judge
 * response only from a judge recording of the same provider and the same model. A judge recording
 * with no provider field counts as groq. The judges are scripted: no key, no network.
 */

const RECORDED_AT = "2026-12-28T10:00:00.000Z";
const LOCAL_MODEL = "qwen3-4b-instruct-2507";
const OTHER_LOCAL_MODEL = "qwen3-8b-instruct";
const TURNS = 3;
const TIMEOUT_MS = 60_000;
const noSleep = async (): Promise<void> => {};
const PROVIDER_LINE = '  "provider": "local",';
const JUDGED_FILES = ["conversation/claimed-check-first-order.json", "conversation/order-status-basic.json"];

async function jsonFilesBelow(dir: string): Promise<string[]> {
  try {
    await stat(dir);
  } catch {
    return [];
  }
  return (await readdir(dir, { recursive: true }))
    .map(String)
    .filter((entry) => entry.endsWith(".json"))
    .sort();
}

describe("planJudge and recordJudge with the judge provider", () => {
  let dir: string;
  let judgeDir: string;
  let suite: SuiteSummary;
  const localConfig: JudgeConfig = resolveJudgeConfig({ model: LOCAL_MODEL });

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-evals-judge-provider-"));
    const scenariosDir = await copySeedScenarios(path.join(dir, "scenarios"));
    const recordingsDir = path.join(dir, "recordings");
    judgeDir = path.join(dir, "judge-recordings");
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
    suite = await runSuite({ scenariosDir, recordingsDir });
  }, TIMEOUT_MS);

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** Records the judge responses of all judged turns with a scripted judge of the model of `config`. */
  async function record(config: JudgeConfig, provider?: "groq" | "local") {
    const adapter = scriptedJudge(() => judgeOutput("faithful", "It agrees."), config.model);
    const result = await recordJudge(suite, {
      adapter,
      recordedAt: RECORDED_AT,
      judgeRecordingsDir: judgeDir,
      config,
      sleep: noSleep,
      ...(provider === undefined ? {} : { provider }),
    });
    return { result, requests: adapter.recordedCalls.length };
  }

  async function fileTexts(): Promise<string[]> {
    return Promise.all(JUDGED_FILES.map((file) => readFile(judgeRecordingFileFor(file, judgeDir), "utf8")));
  }

  it(
    "(a) a match: a local judge recording and a local run of the same model reuse each response",
    async () => {
      const first = await record(localConfig, "local");
      expect(first.requests).toBe(TURNS);
      for (const text of await fileTexts()) {
        expect(text.split("\n")).toContain(PROVIDER_LINE);
      }
      for (const file of JUDGED_FILES) {
        expect((await readRecording(judgeRecordingFileFor(file, judgeDir)))?.provider).toBe("local");
      }

      expect(await planJudge(suite, { judgeRecordingsDir: judgeDir, config: localConfig, provider: "local" })).toMatchObject({
        model: LOCAL_MODEL,
        turns: TURNS,
        cached: TURNS,
        planned: 0,
      });
      const again = await record(localConfig, "local");
      expect(again.requests).toBe(0);
      expect(again.result.requestsSent).toBe(0);
      expect(again.result.filesWritten).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    "(b) a provider mismatch: a judge recording with no provider field and a local run of the same model reuse nothing",
    async () => {
      const groq = await record(localConfig);
      expect(groq.requests).toBe(TURNS);
      for (const text of await fileTexts()) {
        expect(text).not.toContain('"provider"');
      }

      expect(await planJudge(suite, { judgeRecordingsDir: judgeDir, config: localConfig, provider: "local" })).toMatchObject({
        turns: TURNS,
        cached: 0,
        planned: TURNS,
      });
      const local = await record(localConfig, "local");
      expect(local.requests).toBe(TURNS);
      expect(local.result.requestsSent).toBe(TURNS);
      expect(local.result.responsesRecorded).toBe(TURNS);
      expect(local.result.problems).toEqual([]);
      expect(local.result.filesWritten).toEqual(JUDGED_FILES.map((file) => judgeRecordingFileFor(file, judgeDir)));
      for (const text of await fileTexts()) {
        expect(text.split("\n")).toContain(PROVIDER_LINE);
      }
      expect(await planJudge(suite, { judgeRecordingsDir: judgeDir, config: localConfig, provider: "local" })).toMatchObject({
        cached: TURNS,
        planned: 0,
      });
    },
    TIMEOUT_MS,
  );

  it(
    "(c) an old recording: a judge recording with no provider field and a run with no provider (groq) reuse each response",
    async () => {
      const groq = await record(resolveJudgeConfig());
      expect(groq.requests).toBe(TURNS);
      for (const text of await fileTexts()) {
        expect(text).not.toContain('"provider"');
      }
      expect(await planJudge(suite, { judgeRecordingsDir: judgeDir })).toMatchObject({
        model: DEFAULT_JUDGE_MODEL,
        turns: TURNS,
        cached: TURNS,
        planned: 0,
      });
      expect(await planJudge(suite, { judgeRecordingsDir: judgeDir, provider: "groq" })).toMatchObject({ cached: TURNS, planned: 0 });
      const again = await record(resolveJudgeConfig());
      expect(again.requests).toBe(0);
    },
    TIMEOUT_MS,
  );

  it(
    "(d) a local judge recording and a groq run of the same model reuse nothing",
    async () => {
      await record(localConfig, "local");
      expect(await planJudge(suite, { judgeRecordingsDir: judgeDir, config: localConfig })).toMatchObject({
        turns: TURNS,
        cached: 0,
        planned: TURNS,
      });
      expect(await planJudge(suite, { judgeRecordingsDir: judgeDir, config: localConfig, provider: "groq" })).toMatchObject({
        cached: 0,
        planned: TURNS,
      });
      const groq = await record(localConfig, "groq");
      expect(groq.requests).toBe(TURNS);
      for (const text of await fileTexts()) {
        expect(text).not.toContain('"provider"');
      }
    },
    TIMEOUT_MS,
  );

  it(
    "(e) the model still counts: a local judge recording and a local run of another model reuse nothing",
    async () => {
      await record(localConfig, "local");
      const other = resolveJudgeConfig({ model: OTHER_LOCAL_MODEL });
      expect(await planJudge(suite, { judgeRecordingsDir: judgeDir, config: other, provider: "local" })).toMatchObject({
        model: OTHER_LOCAL_MODEL,
        cached: 0,
        planned: TURNS,
      });
    },
    TIMEOUT_MS,
  );
});

interface CliRun {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

describe("the judge command with --judge-provider and judge recordings of another provider", () => {
  let dir: string;
  let scenariosDir: string;
  let recordingsDir: string;
  let judgeDir: string;
  let groqRequests: number;
  let localRequests: number;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-evals-judge-provider-cli-"));
    scenariosDir = await copySeedScenarios(path.join(dir, "scenarios"));
    recordingsDir = path.join(dir, "recordings");
    judgeDir = path.join(dir, "judge-recordings");
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
    groqRequests = 0;
    localRequests = 0;
  }, TIMEOUT_MS);

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function counted(model: string, count: () => void): LlmAdapter {
    const adapter = scriptedJudge(() => judgeOutput("faithful", "It agrees."), model);
    return {
      name: "scripted",
      model: adapter.model,
      stream: (...args) => {
        count();
        return adapter.stream(...args);
      },
    };
  }

  async function cli(argv: readonly string[]): Promise<CliRun> {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io: CliIo = {
      stdout: (text) => stdout.push(...text.split("\n")),
      stderr: (text) => stderr.push(...text.split("\n")),
      cwd: dir,
      env: { GROQ_API_KEY_2: "test-key", LOCAL_LLM_BASE_URL: "http://127.0.0.1:8081/v1" },
      now: () => new Date(RECORDED_AT),
      sleep: noSleep,
      createJudgeAdapter: ({ config }) =>
        counted(config.model, () => {
          groqRequests += 1;
        }),
      createLocalJudgeAdapter: ({ config }) =>
        counted(config.model, () => {
          localRequests += 1;
        }),
    };
    const code = await runCli(argv, io);
    return { code, stdout, stderr };
  }

  const base = (): string[] => [`--dir=${scenariosDir}`, `--recordings=${recordingsDir}`, `--judge-recordings=${judgeDir}`];
  const local = (model: string): string[] => ["--judge-provider=local", `--judge-model=${model}`];

  it(
    "a local plan and a local live run do not reuse the Groq judge recordings of the same model",
    async () => {
      const groqLive = await cli(["judge", ...base(), "--live", "--remaining=1000"]);
      expect(groqLive.code).toBe(0);
      expect(groqRequests).toBe(TURNS);
      expect((await cli(["judge", ...base()])).stdout).toContain(`Turns with a recorded judge response: ${TURNS}`);

      const plan = await cli(["judge", ...base(), ...local(DEFAULT_JUDGE_MODEL)]);
      expect(plan.code).toBe(0);
      expect(plan.stdout).toContain("Turns with a recorded judge response: 0");

      groqRequests = 0;
      const live = await cli(["judge", ...base(), ...local(DEFAULT_JUDGE_MODEL), "--live"]);
      expect(live.code).toBe(0);
      expect(localRequests).toBe(TURNS);
      expect(groqRequests).toBe(0);
    },
    TIMEOUT_MS,
  );

  it(
    "a local live run writes the provider local, a second local run sends nothing, and a groq plan reuses nothing",
    async () => {
      const first = await cli(["judge", ...base(), ...local(LOCAL_MODEL), "--live"]);
      expect(first.code).toBe(0);
      expect(localRequests).toBe(TURNS);
      const files = await jsonFilesBelow(judgeDir);
      expect(files).toHaveLength(JUDGED_FILES.length);
      for (const file of files) {
        expect((await readFile(path.join(judgeDir, file), "utf8")).split("\n")).toContain(PROVIDER_LINE);
      }

      expect((await cli(["judge", ...base(), ...local(LOCAL_MODEL)])).stdout).toContain(
        `Turns with a recorded judge response: ${TURNS}`,
      );

      localRequests = 0;
      const second = await cli(["judge", ...base(), ...local(LOCAL_MODEL), "--live"]);
      expect(second.code).toBe(0);
      expect(localRequests).toBe(0);
      expect(second.stdout).toContain("No judge request is necessary.");

      const groqPlan = await cli(["judge", ...base(), `--judge-model=${LOCAL_MODEL}`]);
      expect(groqPlan.code).toBe(0);
      expect(groqPlan.stdout).toContain("Turns with a recorded judge response: 0");
    },
    TIMEOUT_MS,
  );
});
