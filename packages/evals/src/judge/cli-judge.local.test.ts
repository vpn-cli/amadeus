import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CLI_EXIT_JUDGE_PLAN_REFUSED,
  CLI_EXIT_OK,
  CLI_EXIT_USAGE,
  CLI_USAGE,
  type CliIo,
  runCli,
} from "../cli.js";
import { LOCAL_LLM_BASE_URL_ENV } from "../llm-provider.js";
import { copySeedScenarios, GOOD_RESPONSES, recordToDir } from "../report/testing.js";
import { parseJudgeArgs } from "./cli-judge.js";
import type { JudgeConfig } from "./config.js";
import { judgeOutput, scriptedJudge } from "./testing.js";

/**
 * The judge command with `--judge-provider=local`. The judge is scripted, or the real local adapter
 * sends its requests to a mock server on 127.0.0.1. No test needs a key or a provider.
 */

const NOW = "2026-12-27T10:00:00.000Z";
const TIMEOUT_MS = 60_000;
const LOCAL_MODEL = "qwen3-4b-instruct-2507";
const FAITHFUL_3_OF_3 = "Faithfulness: 3 of 3 (100.0%) judged turns are faithful. Not judged: 0.";
const PROVIDER_LINE = "Judge provider: local (LOCAL_LLM_BASE_URL, no key, no daily limit)";

interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

type LocalOptions = { readonly baseUrl: string; readonly config: JudgeConfig };

/** A scripted local judge factory that keeps its calls and the number of requests. */
function localJudge(): {
  readonly calls: LocalOptions[];
  readonly requests: () => number;
  readonly create: NonNullable<CliIo["createLocalJudgeAdapter"]>;
} {
  const calls: LocalOptions[] = [];
  let requests = 0;
  return {
    calls,
    requests: () => requests,
    create: (options) => {
      calls.push(options);
      const adapter = scriptedJudge(() => judgeOutput("faithful", "It agrees."), options.config.model);
      return {
        name: "local",
        model: adapter.model,
        stream: (...args) => {
          requests += 1;
          return adapter.stream(...args);
        },
      };
    },
  };
}

async function jsonFilesBelow(dir: string): Promise<string[]> {
  try {
    await stat(dir);
  } catch {
    return [];
  }
  return (await readdir(dir, { recursive: true })).map(String).filter((entry) => entry.endsWith(".json"));
}

describe("parseJudgeArgs with --judge-provider", () => {
  it("reads groq and local, and gives a problem for another value or for local with no judge model", () => {
    expect(parseJudgeArgs(["judge"]).judgeProvider).toBe("groq");
    expect(parseJudgeArgs(["judge", "--judge-provider=groq"]).judgeProvider).toBe("groq");
    const local = parseJudgeArgs(["judge", "--judge-provider=local", `--judge-model=${LOCAL_MODEL}`, "--live"]);
    expect(local).toMatchObject({ judgeProvider: "local", judgeModel: LOCAL_MODEL, live: true, problem: null });
    for (const value of ["", "openai", "Local"]) {
      expect(parseJudgeArgs(["judge", `--judge-provider=${value}`, "--judge-model=m"]).problem).toBe(
        "The --judge-provider option needs groq or local.",
      );
    }
    expect(parseJudgeArgs(["judge", "--judge-provider=local"]).problem).toBe(
      "The --judge-provider=local option needs the --judge-model=<model> option.",
    );
  });

  it("the usage text names the option and the variable", () => {
    expect(CLI_USAGE).toContain("--judge-provider=<name>");
    expect(CLI_USAGE).toContain(LOCAL_LLM_BASE_URL_ENV);
  });
});

describe("runCli judge --judge-provider=local", () => {
  let dir: string;
  let scenariosDir: string;
  let recordingsDir: string;
  let judgeDir: string;
  const closers: (() => Promise<void>)[] = [];

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-evals-cli-judge-local-"));
    scenariosDir = await copySeedScenarios(path.join(dir, "scenarios"));
    recordingsDir = path.join(dir, "recordings");
    judgeDir = path.join(dir, "judge-recordings");
    await recordToDir({ recordingsDir, scenariosDir, responses: GOOD_RESPONSES });
  });

  afterEach(async () => {
    for (const close of closers.splice(0)) {
      await close();
    }
    await rm(dir, { recursive: true, force: true });
  });

  async function cli(argv: readonly string[], extra: Partial<Omit<CliIo, "stdout" | "stderr" | "cwd">> = {}): Promise<CliRun> {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(argv, {
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
      cwd: dir,
      env: {},
      now: () => new Date(NOW),
      ...extra,
    });
    return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
  }

  const args = (): string[] => [
    "judge",
    `--dir=${scenariosDir}`,
    `--recordings=${recordingsDir}`,
    "--judge-provider=local",
    `--judge-model=${LOCAL_MODEL}`,
  ];

  it(
    "prints the plan and the provider, and sends no request without --live",
    async () => {
      const judge = localJudge();

      const result = await cli(args(), { createLocalJudgeAdapter: judge.create });

      expect(result.code).toBe(CLI_EXIT_OK);
      const lines = result.stdout.split("\n");
      expect(lines).toContain(`Judge model: ${LOCAL_MODEL}`);
      expect(lines).toContain("Planned judge requests: 3");
      expect(lines).toContain(PROVIDER_LINE);
      expect(lines).toContain("No request was sent. A live run needs the option --live.");
      expect(judge.calls).toHaveLength(0);
      expect(await jsonFilesBelow(judgeDir)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    "records the responses with --live and no --remaining, reads no key, and does not wait",
    async () => {
      const judge = localJudge();
      const sleeps: number[] = [];
      let groqFactoryCalls = 0;

      const live = await cli([...args(), "--live"], {
        env: { [LOCAL_LLM_BASE_URL_ENV]: " http://127.0.0.1:8081/v1/ " },
        createLocalJudgeAdapter: judge.create,
        createJudgeAdapter: () => {
          groqFactoryCalls += 1;
          throw new Error("The groq judge must not be made");
        },
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });

      expect(live.code).toBe(CLI_EXIT_OK);
      expect(live.stderr).toBe("");
      expect(live.stdout).toContain("Judge requests sent: 3. Responses recorded: 3.");
      expect(live.stdout.split("\n")).toContain(FAITHFUL_3_OF_3);
      expect(judge.calls).toHaveLength(1);
      expect(judge.calls[0]?.baseUrl).toBe("http://127.0.0.1:8081/v1");
      expect(judge.calls[0]?.config).toMatchObject({ model: LOCAL_MODEL, temperature: 0, maxTokens: 1024 });
      expect(judge.requests()).toBe(3);
      expect(groqFactoryCalls).toBe(0);
      expect(sleeps).toEqual([0, 0]);
      expect(await jsonFilesBelow(judgeDir)).toHaveLength(2);

      // The run command replays the local judge recordings with the same judge model.
      const run = await cli(["run", `--dir=${scenariosDir}`, `--recordings=${recordingsDir}`, "--judge-provider=local", `--judge-model=${LOCAL_MODEL}`]);
      expect(run.stdout.split("\n")).toContain(FAITHFUL_3_OF_3);
    },
    TIMEOUT_MS,
  );

  it(
    "still checks a given --remaining",
    async () => {
      const judge = localJudge();

      const result = await cli([...args(), "--live", "--remaining=4"], {
        env: { [LOCAL_LLM_BASE_URL_ENV]: "http://127.0.0.1:8081/v1" },
        createLocalJudgeAdapter: judge.create,
      });

      expect(result.code).toBe(CLI_EXIT_JUDGE_PLAN_REFUSED);
      expect(result.stderr).toContain("No request was sent.");
      expect(judge.calls).toHaveLength(0);
    },
    TIMEOUT_MS,
  );

  it(
    "returns 2 and sends no request if LOCAL_LLM_BASE_URL is not set or not an http or https URL",
    async () => {
      const judge = localJudge();

      for (const env of [{}, { [LOCAL_LLM_BASE_URL_ENV]: "  " }, { GROQ_API_KEY_2: "test-key" }]) {
        const result = await cli([...args(), "--live"], { env, createLocalJudgeAdapter: judge.create });
        expect(result.code).toBe(CLI_EXIT_USAGE);
        expect(result.stderr).toBe("The environment variable LOCAL_LLM_BASE_URL is not set. No request was sent.");
      }
      for (const value of ["not a url", "ftp://127.0.0.1:8081/v1"]) {
        const result = await cli([...args(), "--live"], {
          env: { [LOCAL_LLM_BASE_URL_ENV]: value },
          createLocalJudgeAdapter: judge.create,
        });
        expect(result.code).toBe(CLI_EXIT_USAGE);
        expect(result.stderr).toMatch(/^Invalid LOCAL_LLM_BASE_URL: /);
        expect(result.stderr.endsWith("\nNo request was sent.")).toBe(true);
      }
      expect(judge.calls).toHaveLength(0);
      expect(await jsonFilesBelow(judgeDir)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    "with the default factory, the local adapter sends each judge request with no authorization header",
    async () => {
      const requests: { readonly url: string | undefined; readonly headers: IncomingMessage["headers"]; readonly body: Record<string, unknown> }[] = [];
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          requests.push({
            url: req.url,
            headers: req.headers,
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
          });
          res.writeHead(200, { "content-type": "text/event-stream" });
          const text = judgeOutput("faithful", "It agrees.");
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
          res.end("data: [DONE]\n\n");
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new Error("Expected a numeric listen port");
      }

      const live = await cli([...args(), "--live"], {
        env: { [LOCAL_LLM_BASE_URL_ENV]: `http://127.0.0.1:${address.port}/v1`, GROQ_API_KEY_2: "test-key" },
      });

      expect(live.code).toBe(CLI_EXIT_OK);
      expect(live.stdout).toContain("Judge requests sent: 3. Responses recorded: 3.");
      expect(live.stdout.split("\n")).toContain(FAITHFUL_3_OF_3);
      expect(requests).toHaveLength(3);
      for (const request of requests) {
        expect(request.url).toBe("/v1/chat/completions");
        expect(request.headers.authorization).toBeUndefined();
        expect(request.body.model).toBe(LOCAL_MODEL);
        expect(request.body.temperature).toBe(0);
        expect(request.body.max_tokens).toBe(1024);
        expect(request.body).not.toHaveProperty("reasoning_effort");
        expect(request.body).not.toHaveProperty("reasoning_format");
      }
    },
    TIMEOUT_MS,
  );
});
