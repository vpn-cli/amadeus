import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { LlmAdapter, LlmMessage, LlmStreamEvent } from "@amadeus/server/src/adapters/types.js";
import { buildSummaryRequest } from "@amadeus/server/src/summary/prompt.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLI_USAGE, type CliIo, runCli } from "../cli.js";
import type { SummaryAdapterOptions } from "../cli-shared.js";
import { formatSummaryPlan, parseSummaryArgs } from "./cli-summary.js";
import { DEFAULT_SUMMARY_FIXTURES_DIR, type LoadedSummaryFixture, loadSummaryFixtures, SUMMARY_FIXTURE_IDS } from "./fixture.js";
import { summaryRequestKey, writeSummaryRecording } from "./recording.js";
import { SUMMARY_NOT_RUN_LINE } from "./replay.js";
import { CORRECT_SUMMARY_REPLIES, summaryReplyText } from "./testing.js";

/**
 * Locked test of the verifier (run 20261228-1539-sumeval, subtask S4). It checks the command
 * `pnpm eval summary` with a scripted adapter factory. No test sends a request or reads a key file.
 */

const TIMEOUT_MS = 60_000;
const NOW = "2026-12-28T10:00:00.000Z";
const KEY = "test-key-123";
const DEFAULT_MODEL = "openai/gpt-oss-20b";
const LOCAL_MODEL = "qwen3-4b-instruct-2507";
const allPass = (provider: string, model: string): string =>
  "RESULT summary-quality n=9 valid=9 passed=9 missed=0 invented=0 status_wrong=0 not_found_wrong=0 invalid=0 not_found_omitted=0" +
  ` provider=${provider} model=${model}`;
const NO_LIVE_LINE = "No request was sent. A live run needs the option --live.";

const PACKAGE_DIR = fileURLToPath(new URL("../..", import.meta.url));
const REPO_DIR = path.resolve(PACKAGE_DIR, "..", "..");
const LAUNCHER = path.join(PACKAGE_DIR, "scripts", "run-cli.mjs");

interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly stderrParts: readonly string[];
  readonly sleeps: readonly number[];
  readonly creates: readonly SummaryAdapterOptions[];
  readonly requests: number;
}

interface CliOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  /** The reply of one fixture ID. A throw is a failed request. */
  readonly answer?: (id: string) => string;
  readonly createThrows?: string;
}

let fixtures: LoadedSummaryFixture[] = [];

function idOfRequest(messages: readonly LlmMessage[]): string {
  const user = messages.find((message) => message.role === "user")?.content;
  for (const { fixture } of fixtures) {
    const request = buildSummaryRequest({ transcript: fixture.transcript, endReason: fixture.end_reason });
    if (request.messages[1]?.content === user) {
      return fixture.id;
    }
  }
  throw new Error("The request is not the summary request of a fixture.");
}

async function cli(argv: readonly string[], options: CliOptions = {}): Promise<CliRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const sleeps: number[] = [];
  const creates: SummaryAdapterOptions[] = [];
  let requests = 0;
  const answer = options.answer ?? ((id: string): string => CORRECT_SUMMARY_REPLIES[id] ?? "");
  const io: CliIo = {
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    cwd: options.cwd ?? tmpdir(),
    env: options.env ?? {},
    now: () => new Date(NOW),
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    createSummaryAdapter: (adapterOptions) => {
      creates.push(adapterOptions);
      if (options.createThrows !== undefined) {
        throw new Error(options.createThrows);
      }
      const adapter: LlmAdapter = {
        name: adapterOptions.provider,
        model: adapterOptions.model,
        stream: (messages): AsyncIterable<LlmStreamEvent> => {
          requests += 1;
          const id = idOfRequest(messages);
          return (async function* (): AsyncGenerator<LlmStreamEvent> {
            yield { type: "token", text: answer(id) };
            yield { type: "done", finishReason: "stop" };
          })();
        },
      };
      return adapter;
    },
  };
  const code = await runCli(argv, io);
  return {
    code,
    stdout: stdout.join("\n"),
    stderr: stderr.join("\n"),
    stderrParts: stderr,
    sleeps,
    creates,
    requests,
  };
}

async function jsonFiles(dir: string): Promise<string[]> {
  try {
    await stat(dir);
  } catch {
    return [];
  }
  return (await readdir(dir, { recursive: true })).map(String).filter((entry) => entry.endsWith(".json")).sort();
}

const lines = (text: string): string[] => text.split(/\r?\n/);
const resultLines = (text: string): string[] => lines(text).filter((line) => line.startsWith("RESULT "));
const planLines = (provider: string, model: string): string[] => [
  "Summary prompt version: summary-v1",
  `Summary provider: ${provider}`,
  `Summary model: ${model}`,
  "Summary fixtures: 9",
  "Planned summary requests of a live run: 9",
];

describe("the summary command", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-summary-cli-"));
    fixtures = await loadSummaryFixtures(DEFAULT_SUMMARY_FIXTURES_DIR);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("without --live: prints the plan and the not-run line, makes no adapter and writes no file", async () => {
    const rec = path.join(dir, "rec");
    await mkdir(rec);
    const run = await cli(["summary", `--summary-recordings=${rec}`], { env: { GROQ_API_KEY_2: KEY } });

    expect(run.code).toBe(0);
    expect(run.creates).toEqual([]);
    expect(run.requests).toBe(0);
    expect(run.stderr).toBe("");
    const out = lines(run.stdout);
    for (const line of [...planLines("groq", DEFAULT_MODEL), NO_LIVE_LINE, SUMMARY_NOT_RUN_LINE]) {
      expect(out).toContain(line);
    }
    expect(resultLines(run.stdout)).toEqual([]);
    expect(await jsonFiles(rec)).toEqual([]);
    expect(await jsonFiles(dir)).toEqual([]);
  });

  it(
    "a live groq run: the key of GROQ_API_KEY_2, 9 recordings, a wait of 8000 ms between 2 requests and the RESULT line",
    async () => {
      const rec = path.join(dir, "rec");
      const run = await cli(["summary", "--live", `--summary-recordings=${rec}`], { env: { GROQ_API_KEY_2: KEY, GROQ_API_KEY: "alias-1" } });

      expect(run.code).toBe(0);
      expect(run.creates).toEqual([{ provider: "groq", model: DEFAULT_MODEL, apiKey: KEY, baseUrl: null }]);
      expect(run.requests).toBe(9);
      expect(run.sleeps).toEqual(Array.from({ length: 8 }, () => 8000));
      expect(await jsonFiles(rec)).toEqual(SUMMARY_FIXTURE_IDS.map((id) => `${id}.json`));
      const out = lines(run.stdout);
      for (const line of planLines("groq", DEFAULT_MODEL)) {
        expect(out).toContain(line);
      }
      expect(out).toContain("Summary requests sent: 9. Replies recorded: 9.");
      expect(out.filter((line) => line.startsWith("Wrote the summary recording: "))).toHaveLength(9);
      expect(resultLines(run.stdout)).toEqual([allPass("groq", DEFAULT_MODEL)]);
      expect(run.stdout.includes(KEY)).toBe(false);
      expect(run.stderr.includes(KEY)).toBe(false);
      const first = JSON.parse(await readFile(path.join(rec, "cancel-order.json"), "utf8")) as Record<string, unknown>;
      expect(first).toMatchObject({ fixture_id: "cancel-order", provider: "groq", model: DEFAULT_MODEL, recorded_at: NOW });
    },
    TIMEOUT_MS,
  );

  it("a live groq run reads the key from the variable of --key-env", async () => {
    const rec = path.join(dir, "rec");
    const run = await cli(["summary", "--live", "--key-env=EVAL_SUMMARY_KEY", `--summary-recordings=${rec}`], {
      env: { EVAL_SUMMARY_KEY: "k-999", GROQ_API_KEY_2: KEY },
    });

    expect(run.code).toBe(0);
    expect(run.creates).toEqual([{ provider: "groq", model: DEFAULT_MODEL, apiKey: "k-999", baseUrl: null }]);
    expect(run.stdout.includes("k-999")).toBe(false);
  });

  it("a live local run: no key, the base URL of LOCAL_LLM_BASE_URL, no wait, and a relative recording folder from cwd", async () => {
    const run = await cli(["summary", "--live", "--summary-provider=local", `--summary-model=${LOCAL_MODEL}`, "--summary-recordings=rec-local"], {
      env: { LOCAL_LLM_BASE_URL: "http://127.0.0.1:8081" },
      cwd: dir,
    });

    expect(run.code).toBe(0);
    expect(run.creates).toEqual([{ provider: "local", model: LOCAL_MODEL, apiKey: "", baseUrl: "http://127.0.0.1:8081" }]);
    expect(run.sleeps).toEqual([]);
    expect(run.requests).toBe(9);
    expect(await jsonFiles(path.join(dir, "rec-local"))).toEqual(SUMMARY_FIXTURE_IDS.map((id) => `${id}.json`));
    const out = lines(run.stdout);
    for (const line of planLines("local", LOCAL_MODEL)) {
      expect(out).toContain(line);
    }
    expect(resultLines(run.stdout)).toEqual([allPass("local", LOCAL_MODEL)]);
  });

  it("a live groq run with no key variable gives exit 2, makes no adapter and writes no file", async () => {
    const rec = path.join(dir, "rec");
    const run = await cli(["summary", "--live", `--summary-recordings=${rec}`], { env: { GROQ_API_KEY: "alias-1" } });

    expect(run.code).toBe(2);
    expect(run.stderrParts).toEqual(["The environment variable GROQ_API_KEY_2 is not set. No request was sent."]);
    expect(run.creates).toEqual([]);
    expect(run.requests).toBe(0);
    expect(await jsonFiles(rec)).toEqual([]);
  });

  it("a live local run with no LOCAL_LLM_BASE_URL gives exit 2, makes no adapter and writes no file", async () => {
    const rec = path.join(dir, "rec");
    const run = await cli(["summary", "--live", "--summary-provider=local", `--summary-model=${LOCAL_MODEL}`, `--summary-recordings=${rec}`]);

    expect(run.code).toBe(2);
    expect(run.stderr).toContain("LOCAL_LLM_BASE_URL");
    expect(run.creates).toEqual([]);
    expect(await jsonFiles(rec)).toEqual([]);
  });

  it("--summary-provider=local with no --summary-model, and --summary-provider=openai, give exit 2", async () => {
    const local = await cli(["summary", "--live", "--summary-provider=local"], { env: { LOCAL_LLM_BASE_URL: "http://127.0.0.1:8081" } });
    expect(local.code).toBe(2);
    expect(local.stderrParts).toEqual([
      `The --summary-provider=local option needs the --summary-model=<model> option.\n\n${CLI_USAGE}`,
    ]);
    expect(local.creates).toEqual([]);

    const openai = await cli(["summary", "--live", "--summary-provider=openai", "--summary-model=m"], { env: { LOCAL_LLM_BASE_URL: "http://127.0.0.1:8081" } });
    expect(openai.code).toBe(2);
    expect(openai.stderrParts).toEqual([`The --summary-provider option needs groq or local.\n\n${CLI_USAGE}`]);
    expect(openai.creates).toEqual([]);
  });

  it("an adapter that throws for one fixture gives exit 8, 8 files and a stderr line that starts with 'fixture '", async () => {
    const rec = path.join(dir, "rec");
    const run = await cli(["summary", "--live", `--summary-recordings=${rec}`], {
      env: { GROQ_API_KEY_2: KEY },
      answer: (id) => {
        if (id === "goodbye-end") {
          throw new Error(`socket hang up for ${KEY}`);
        }
        return CORRECT_SUMMARY_REPLIES[id] ?? "";
      },
    });

    expect(run.code).toBe(8);
    expect(await jsonFiles(rec)).toHaveLength(8);
    expect(lines(run.stderr).some((line) => line.startsWith("fixture goodbye-end: "))).toBe(true);
    expect(lines(run.stdout)).toContain("Summary requests sent: 9. Replies recorded: 8.");
    expect(run.stdout.includes(KEY)).toBe(false);
    expect(run.stderr.includes(KEY)).toBe(false);
  });

  it("an adapter factory that throws gives exit 2 and the message with 'No request was sent.'", async () => {
    const rec = path.join(dir, "rec");
    const run = await cli(["summary", "--live", `--summary-recordings=${rec}`], { env: { GROQ_API_KEY_2: KEY }, createThrows: "bad adapter" });

    expect(run.code).toBe(2);
    expect(run.stderrParts).toEqual(["bad adapter\nNo request was sent."]);
    expect(await jsonFiles(rec)).toEqual([]);
  });

  it("an out-of-date recording gives exit 4, and a rule failure does not change the exit code", async () => {
    const rec = path.join(dir, "rec");
    for (const { fixture } of fixtures) {
      await writeSummaryRecording(rec, {
        version: 1,
        fixture_id: fixture.id,
        provider: "groq",
        model: DEFAULT_MODEL,
        prompt_version: "summary-v1",
        request_key: summaryRequestKey(fixture, DEFAULT_MODEL),
        recorded_at: NOW,
        reply: fixture.id === "one-found-order" ? summaryReplyText([]) : (CORRECT_SUMMARY_REPLIES[fixture.id] ?? ""),
      });
    }
    const failing = await cli(["summary", `--summary-recordings=${rec}`]);
    expect(failing.code).toBe(0);
    expect(lines(failing.stdout)).toContain("fixture one-found-order: fail A missed=1042");
    expect(resultLines(failing.stdout)).toHaveLength(1);

    const stale = JSON.parse(await readFile(path.join(rec, "two-found-orders.json"), "utf8")) as Record<string, unknown>;
    await writeFile(path.join(rec, "two-found-orders.json"), JSON.stringify({ ...stale, prompt_version: "summary-v0" }), "utf8");
    const outOfDate = await cli(["summary", `--summary-recordings=${rec}`]);
    expect(outOfDate.code).toBe(4);
    expect(lines(outOfDate.stdout).some((line) => line.startsWith("fixture two-found-orders: out of date: "))).toBe(true);
  });

  it("a bad --fixtures folder gives exit 1", async () => {
    const bad = path.join(dir, "fixtures");
    await mkdir(bad);
    await writeFile(path.join(bad, "a-bad.json"), "{ not json", "utf8");
    const run = await cli(["summary", "--fixtures=fixtures", `--summary-recordings=${path.join(dir, "rec")}`], { cwd: dir });

    expect(run.code).toBe(1);
    expect(run.stderr.startsWith("Summary fixture problems (")).toBe(true);
  });

  it("summary --nothing gives exit 2 and the usage text", async () => {
    const run = await cli(["summary", "--nothing"]);
    expect(run.code).toBe(2);
    expect(run.stderrParts).toEqual([`Unknown option "--nothing".\n\n${CLI_USAGE}`]);
    expect(run.stdout).toBe("");
  });
});

describe("parseSummaryArgs", () => {
  it("gives the defaults and reads the 6 options", () => {
    expect(parseSummaryArgs(["--", "summary"])).toEqual({
      fixtures: null,
      summaryRecordings: null,
      summaryModel: null,
      summaryProvider: "groq",
      live: false,
      keyEnv: "GROQ_API_KEY_2",
      problem: null,
    });
    expect(
      parseSummaryArgs([
        "summary",
        "--fixtures=f",
        "--summary-recordings=r",
        "--summary-provider=local",
        "--summary-model=m",
        "--live",
        "--key-env=MY_KEY",
      ]),
    ).toEqual({
      fixtures: "f",
      summaryRecordings: "r",
      summaryModel: "m",
      summaryProvider: "local",
      live: true,
      keyEnv: "MY_KEY",
      problem: null,
    });
    expect(parseSummaryArgs(["summary", "--summary-provider=groq"]).summaryProvider).toBe("groq");
  });

  it("gives each exact problem text", () => {
    const problem = (...args: string[]): string | null => parseSummaryArgs(["summary", ...args]).problem;
    expect(problem("--fixtures=")).toBe("The --fixtures option needs a path.");
    expect(problem("--summary-recordings=")).toBe("The --summary-recordings option needs a path.");
    expect(problem("--summary-model=")).toBe("The --summary-model option needs a model.");
    expect(problem("--summary-provider=openai", "--summary-model=m")).toBe("The --summary-provider option needs groq or local.");
    expect(problem("--key-env=")).toBe("The --key-env option needs a name.");
    expect(problem("--nothing")).toBe('Unknown option "--nothing".');
    expect(problem("extra")).toBe('Unexpected argument "extra".');
    expect(problem("summary")).toBe('Unexpected argument "summary".');
    expect(problem("--summary-provider=local")).toBe("The --summary-provider=local option needs the --summary-model=<model> option.");
    expect(problem("--nothing", "extra")).toBe('Unknown option "--nothing".');
  });
});

describe("formatSummaryPlan", () => {
  it("gives exactly 5 lines", () => {
    expect(formatSummaryPlan({ provider: "local", model: "m/x", fixtures: 3 }).split("\n")).toEqual([
      "Summary prompt version: summary-v1",
      "Summary provider: local",
      "Summary model: m/x",
      "Summary fixtures: 3",
      "Planned summary requests of a live run: 3",
    ]);
  });
});

describe("the usage text of the summary command", () => {
  const usage = CLI_USAGE.split("\n");

  it("names the summary command and its options", () => {
    expect(usage.filter((line) => /^\s+summary\s/.test(line))).toHaveLength(1);
    expect(usage.some((line) => /^ {2}summary {2,}\S/.test(line))).toBe(true);
    expect(usage).toContain("Options of the summary command:");
    for (const option of ["--fixtures=<path>", "--summary-recordings=<path>", "--summary-provider=<name>", "--summary-model=<model>", "--live", "--key-env=<name>"]) {
      expect(CLI_USAGE).toContain(option);
    }
  });

  it("keeps the exit code lines, the record command line and the block of the record command", () => {
    for (const pattern of [/^\s+5\s/, /^\s+6\s/, /^\s+7\s/, /^\s+8\s/, /^\s+record\s/]) {
      expect(usage.filter((line) => pattern.test(line)), String(pattern)).toHaveLength(1);
    }
    const start = usage.indexOf("Options of the record command:");
    expect(start).toBeGreaterThan(0);
    const end = usage.indexOf("", start);
    expect(usage.slice(start, end)).toEqual([
      "Options of the record command:",
      "  --recordings=<path>        The recording directory (default: packages/evals/recordings).",
      "  --live                     Read the remaining requests of the model, and record the scenarios",
      "                             that fit. Without this option, the command sends no request.",
      "  --key-env=<name>           The environment variable with the API key of a live run",
      "                             (default: GROQ_API_KEY_2). No output shows the key.",
      "  --caller                   Plan and record the calls of the simulated caller, not the",
      "                             scenarios. The options of the simulated caller also apply.",
      "  --caller-provider=<name>   With --caller: the provider of the caller model, groq (default)",
      "                             or local. With local, a live run sends the caller requests to",
      "                             the local OpenAI-compatible server of LOCAL_LLM_BASE_URL, with no",
      "                             key, and needs --caller-model. The agent model stays on Groq.",
    ]);
  });
});

describe("the root eval script with the summary command", () => {
  it(
    "prints the not-run line and exits 0 with no key and an empty recording folder, from the repo root",
    async () => {
      const rec = await mkdtemp(path.join(tmpdir(), "amadeus-summary-launcher-"));
      try {
        const env: NodeJS.ProcessEnv = { ...process.env };
        for (const name of ["INIT_CWD", "GROQ_API_KEY", "GROQ_API_KEY_2", "GROQ_API_KEY_3", "LOCAL_LLM_BASE_URL"]) {
          delete env[name];
        }
        const result = spawnSync(process.execPath, [LAUNCHER, "summary", `--summary-recordings=${rec}`], {
          cwd: REPO_DIR,
          env,
          encoding: "utf8",
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain(SUMMARY_NOT_RUN_LINE);
        expect(result.stdout).toContain(NO_LIVE_LINE);
        expect(await jsonFiles(rec)).toEqual([]);
      } finally {
        await rm(rec, { recursive: true, force: true });
      }
    },
    TIMEOUT_MS,
  );
});
