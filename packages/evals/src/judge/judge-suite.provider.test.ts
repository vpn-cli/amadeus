import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runSuite, type SuiteSummary } from "../report/run-suite.js";
import { copySeedScenarios, GOOD_RESPONSES, recordToDir } from "../report/testing.js";
import { type JudgeConfig, resolveJudgeConfig } from "./config.js";
import { recordJudge } from "./judge-record.js";
import { judgeSuite } from "./judge-suite.js";
import type { FaithfulnessSummary } from "./summary.js";
import { judgeOutput, scriptedJudge } from "./testing.js";

/**
 * Locked test of run 20261228-1940-crfix, subtask S3. The judge replay (judgeSuite) takes a verdict
 * only from a judge recording of the judge provider of the run. A judge recording with no provider
 * field counts as groq. The judges are scripted: no key, no network.
 */

const RECORDED_AT = "2026-12-28T10:00:00.000Z";
const LOCAL_MODEL = "qwen3-4b-instruct-2507";
const TURNS = 3;
const TIMEOUT_MS = 60_000;
const noSleep = async (): Promise<void> => {};

function staleDetail(recordingProvider: string, runProvider: string): string {
  return `The judge recording was made by the provider ${recordingProvider}, not by the judge provider ${runProvider} of this run. Record the judge again.`;
}

function judged(summary: FaithfulnessSummary) {
  return summary.turns.filter((turn) => turn.route === "judge");
}

describe("judgeSuite with the judge provider", () => {
  let dir: string;
  let judgeDir: string;
  let suite: SuiteSummary;
  const localConfig: JudgeConfig = resolveJudgeConfig({ model: LOCAL_MODEL });

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-evals-judge-suite-provider-"));
    const scenariosDir = await copySeedScenarios(path.join(dir, "scenarios"));
    const recordingsDir = path.join(dir, "recordings");
    judgeDir = path.join(dir, "judge-recordings");
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
    suite = await runSuite({ scenariosDir, recordingsDir });
  }, TIMEOUT_MS);

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function record(config: JudgeConfig, provider?: "groq" | "local"): Promise<void> {
    const result = await recordJudge(suite, {
      adapter: scriptedJudge(() => judgeOutput("faithful", "It agrees."), config.model),
      recordedAt: RECORDED_AT,
      judgeRecordingsDir: judgeDir,
      config,
      sleep: noSleep,
      ...(provider === undefined ? {} : { provider }),
    });
    expect(result.requestsSent).toBe(TURNS);
  }

  it(
    "a local judge recording replayed with the provider local gives verdicts and the provider local",
    async () => {
      await record(localConfig, "local");
      const summary = await judgeSuite(suite, { judgeRecordingsDir: judgeDir, config: localConfig, provider: "local" });
      expect(summary.provider).toBe("local");
      expect(summary.model).toBe(LOCAL_MODEL);
      expect(summary.judgeRan).toBe(true);
      expect(judged(summary)).toHaveLength(TURNS);
      for (const turn of judged(summary)) {
        expect(turn.verdict).toBe("faithful");
        expect(turn.notJudged).toBeNull();
      }
    },
    TIMEOUT_MS,
  );

  it(
    "the same local judge recording replayed with no provider gives stale_recording and the provider groq",
    async () => {
      await record(localConfig, "local");
      const summary = await judgeSuite(suite, { judgeRecordingsDir: judgeDir, config: localConfig });
      expect(summary.provider).toBe("groq");
      expect(summary.judgeRan).toBe(true);
      expect(judged(summary)).toHaveLength(TURNS);
      for (const turn of judged(summary)) {
        expect(turn.verdict).toBeNull();
        expect(turn.notJudged).toBe("stale_recording");
        expect(turn.detail).toBe(staleDetail("local", "groq"));
      }
      const explicit = await judgeSuite(suite, { judgeRecordingsDir: judgeDir, config: localConfig, provider: "groq" });
      expect(explicit).toEqual(summary);
    },
    TIMEOUT_MS,
  );

  it(
    "a judge recording with no provider field replayed with the provider local gives stale_recording",
    async () => {
      await record(localConfig);
      const summary = await judgeSuite(suite, { judgeRecordingsDir: judgeDir, config: localConfig, provider: "local" });
      expect(summary.provider).toBe("local");
      expect(summary.judgeRan).toBe(true);
      expect(judged(summary)).toHaveLength(TURNS);
      for (const turn of judged(summary)) {
        expect(turn.verdict).toBeNull();
        expect(turn.notJudged).toBe("stale_recording");
        expect(turn.detail).toBe(staleDetail("groq", "local"));
      }
    },
    TIMEOUT_MS,
  );

  it(
    "a judge recording with no provider field replayed with no provider gives verdicts and the provider groq",
    async () => {
      const config = resolveJudgeConfig();
      await record(config);
      const summary = await judgeSuite(suite, { judgeRecordingsDir: judgeDir, config });
      expect(summary.provider).toBe("groq");
      expect(summary.model).toBe("openai/gpt-oss-120b");
      expect(summary.judgeRan).toBe(true);
      expect(judged(summary)).toHaveLength(TURNS);
      for (const turn of judged(summary)) {
        expect(turn.verdict).toBe("faithful");
      }
    },
    TIMEOUT_MS,
  );

  it(
    "the turns that do not go to the judge keep their result for each provider",
    async () => {
      await record(localConfig, "local");
      const local = await judgeSuite(suite, { judgeRecordingsDir: judgeDir, config: localConfig, provider: "local" });
      const groq = await judgeSuite(suite, { judgeRecordingsDir: judgeDir, config: localConfig });
      const notSent = (summary: FaithfulnessSummary) => summary.turns.filter((turn) => turn.route !== "judge");
      expect(notSent(local).length).toBeGreaterThan(0);
      expect(notSent(groq)).toEqual(notSent(local));
    },
    TIMEOUT_MS,
  );
});
