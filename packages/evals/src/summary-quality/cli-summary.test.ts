import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { LlmAdapter, LlmMessage, LlmStreamEvent } from "@amadeus/server/src/adapters/types.js";
import { buildSummaryRequest } from "@amadeus/server/src/summary/prompt.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CLI_USAGE, type CliIo, runCli } from "../cli.js";
import type { SummaryAdapterOptions } from "../cli-shared.js";
import { formatSummaryPlan, parseSummaryArgs } from "./cli-summary.js";
import { DEFAULT_SUMMARY_FIXTURES_DIR, type LoadedSummaryFixture, loadSummaryFixtures } from "./fixture.js";
import { summaryRequestKey, writeSummaryRecording } from "./recording.js";
import { SUMMARY_NOT_RUN_LINE } from "./replay.js";
import { CORRECT_SUMMARY_REPLIES } from "./testing.js";

/**
 * Tests of the summary command (`pnpm eval summary`). A scripted createSummaryAdapter gives the
 * replies, so no test sends a request to a provider, and no test reads a key file. Each test uses a
 * temporary recording folder, never the default folder.
 */

const KEY = "test-key-123";
const SUMMARY_MODEL = "openai/gpt-oss-20b";
const LOCAL_MODEL = "qwen3-4b-instruct-2507";
const LOCAL_URL = "http://127.0.0.1:8081";
const NO_REQUEST = "No request was sent. A live run needs the option --live.";
const allPass = (provider: string, model: string): string =>
  "RESULT summary-quality n=9 valid=9 passed=9 missed=0 invented=0 status_wrong=0 not_found_wrong=0 invalid=0 not_found_omitted=0" +
  ` provider=${provider} model=${model}`;

const PACKAGE_DIR = fileURLToPath(new URL("../..", import.meta.url));
const REPO_DIR = path.resolve(PACKAGE_DIR, "..", "..");
const LAUNCHER = path.join(PACKAGE_DIR, "scripts", "run-cli.mjs");

let fixtures: LoadedSummaryFixture[] = [];
/** The user message of the summary request of each fixture, to the fixture ID. */
let idOfUserText = new Map<string, string>();

beforeAll(async () => {
  fixtures = await loadSummaryFixtures(DEFAULT_SUMMARY_FIXTURES_DIR);
  idOfUserText = new Map(
    fixtures.map(({ fixture }) => [
      buildSummaryRequest({ transcript: fixture.transcript, endReason: fixture.end_reason }).messages[1]?.content ?? "",
      fixture.id,
    ]),
  );
});

function fixtureIdOf(messages: readonly LlmMessage[]): string {
  const user = messages.find((message) => message.role === "user")?.content ?? "";
  const id = idOfUserText.get(user);
  if (id === undefined) {
    throw new Error("The request is not the summary request of a fixture.");
  }
  return id;
}

interface Run {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
  readonly sleeps: number[];
  readonly spy: SummaryAdapterOptions[];
}

async function runSummary(
  argv: readonly string[],
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly cwd?: string;
    readonly reply?: (fixtureId: string) => string;
  } = {},
): Promise<Run> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const sleeps: number[] = [];
  const spy: SummaryAdapterOptions[] = [];
  const reply = options.reply ?? ((id: string): string => CORRECT_SUMMARY_REPLIES[id] ?? "");
  const io: CliIo = {
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    cwd: options.cwd ?? tmpdir(),
    env: options.env ?? {},
    now: () => new Date("2026-12-28T12:00:00.000Z"),
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    createSummaryAdapter: (adapterOptions) => {
      spy.push(adapterOptions);
      const adapter: LlmAdapter = {
        name: adapterOptions.provider,
        model: adapterOptions.model,
        stream: (messages): AsyncIterable<LlmStreamEvent> => {
          const id = fixtureIdOf(messages);
          return (async function* (): AsyncGenerator<LlmStreamEvent> {
            yield { type: "token", text: reply(id) };
            yield { type: "done", finishReason: "stop" };
          })();
        },
      };
      return adapter;
    },
  };
  const code = await runCli(argv, io);
  return { code, stdout, stderr, sleeps, spy };
}

async function filesIn(dir: string): Promise<string[]> {
  try {
    await stat(dir);
  } catch {
    return [];
  }
  return (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
}

const linesOf = (parts: readonly string[]): string[] => parts.join("\n").split("\n");

describe("pnpm eval summary", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-cli-summary-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("without --live, prints the plan, the no-request line and the not-run line, and does not call createSummaryAdapter", async () => {
    const run = await runSummary(["summary", `--summary-recordings=${dir}`], { env: { GROQ_API_KEY_2: KEY } });

    expect(run.code).toBe(0);
    expect(run.spy).toEqual([]);
    expect(run.sleeps).toEqual([]);
    const out = run.stdout.join("\n");
    expect(out).toContain(
      [
        "Summary prompt version: summary-v1",
        "Summary provider: groq",
        `Summary model: ${SUMMARY_MODEL}`,
        "Summary fixtures: 9",
        "Planned summary requests of a live run: 9",
      ].join("\n"),
    );
    expect(out).toContain(NO_REQUEST);
    expect(out).toContain(SUMMARY_NOT_RUN_LINE);
    expect(out.split("\n").filter((line) => line.startsWith("RESULT "))).toEqual([]);
    expect(await filesIn(dir)).toEqual([]);
  });

  it("a live groq run uses the key of GROQ_API_KEY_2, writes 9 recordings, waits 8000 ms between 2 requests and prints the RESULT line", async () => {
    const run = await runSummary(["summary", "--live", `--summary-recordings=${dir}`], { env: { GROQ_API_KEY_2: KEY } });

    expect(run.code).toBe(0);
    expect(run.spy).toEqual([{ provider: "groq", model: SUMMARY_MODEL, apiKey: KEY, baseUrl: null }]);
    expect(await filesIn(dir)).toHaveLength(9);
    expect(run.sleeps).toEqual([8000, 8000, 8000, 8000, 8000, 8000, 8000, 8000]);
    const out = linesOf(run.stdout);
    expect(out).toContain("Summary requests sent: 9. Replies recorded: 9.");
    expect(out).toContain(allPass("groq", SUMMARY_MODEL));
    expect(out.filter((line) => line.startsWith("Wrote the summary recording: "))).toHaveLength(9);
    expect([...run.stdout, ...run.stderr].some((text) => text.includes(KEY))).toBe(false);
    expect(run.stderr).toEqual([]);
  });

  it("a live local run sends no key, uses LOCAL_LLM_BASE_URL and does not wait", async () => {
    const run = await runSummary(
      ["summary", "--live", "--summary-provider=local", `--summary-model=${LOCAL_MODEL}`, `--summary-recordings=${dir}`],
      { env: { LOCAL_LLM_BASE_URL: LOCAL_URL } },
    );

    expect(run.code).toBe(0);
    expect(run.spy).toEqual([{ provider: "local", model: LOCAL_MODEL, apiKey: "", baseUrl: LOCAL_URL }]);
    expect(run.sleeps).toEqual([]);
    expect(await filesIn(dir)).toHaveLength(9);
    expect(linesOf(run.stdout)).toContain(allPass("local", LOCAL_MODEL));
    expect(linesOf(run.stdout)).toContain("Summary provider: local");
  });

  it("a live groq run with no key variable gives exit 2, no adapter and no file", async () => {
    const run = await runSummary(["summary", "--live", `--summary-recordings=${dir}`]);

    expect(run.code).toBe(2);
    expect(run.stderr).toEqual(["The environment variable GROQ_API_KEY_2 is not set. No request was sent."]);
    expect(run.spy).toEqual([]);
    expect(await filesIn(dir)).toEqual([]);
  });

  it("a live local run with no LOCAL_LLM_BASE_URL gives exit 2", async () => {
    const run = await runSummary([
      "summary",
      "--live",
      "--summary-provider=local",
      `--summary-model=${LOCAL_MODEL}`,
      `--summary-recordings=${dir}`,
    ]);

    expect(run.code).toBe(2);
    expect(run.stderr.join("\n")).toContain("LOCAL_LLM_BASE_URL");
    expect(run.spy).toEqual([]);
    expect(await filesIn(dir)).toEqual([]);
  });

  it("--summary-provider=local with no --summary-model gives exit 2 and the exact problem text", async () => {
    const run = await runSummary(["summary", "--live", "--summary-provider=local", `--summary-recordings=${dir}`], {
      env: { LOCAL_LLM_BASE_URL: LOCAL_URL },
    });

    expect(run.code).toBe(2);
    expect(run.stderr).toEqual([`The --summary-provider=local option needs the --summary-model=<model> option.\n\n${CLI_USAGE}`]);
    expect(run.spy).toEqual([]);
  });

  it("an adapter that throws for one fixture gives exit 8, 8 files and a stderr line that starts with 'fixture '", async () => {
    const run = await runSummary(["summary", "--live", `--summary-recordings=${dir}`], {
      env: { GROQ_API_KEY_2: KEY },
      reply: (id) => {
        if (id === "no-order-id") {
          throw new Error(`connection reset (${KEY})`);
        }
        return CORRECT_SUMMARY_REPLIES[id] ?? "";
      },
    });

    expect(run.code).toBe(8);
    expect(await filesIn(dir)).toHaveLength(8);
    expect(linesOf(run.stderr).some((line) => line.startsWith("fixture "))).toBe(true);
    expect(linesOf(run.stderr)).toContain("fixture no-order-id: no complete reply: connection reset ([key])");
    expect(linesOf(run.stdout)).toContain("Summary requests sent: 9. Replies recorded: 8.");
    expect(linesOf(run.stdout)).toContain("fixture no-order-id: not recorded");
    expect([...run.stdout, ...run.stderr].some((text) => text.includes(KEY))).toBe(false);
  });

  it("an out-of-date recording gives exit 4", async () => {
    for (const { fixture } of fixtures) {
      await writeSummaryRecording(dir, {
        version: 1,
        fixture_id: fixture.id,
        provider: "groq",
        model: SUMMARY_MODEL,
        prompt_version: "summary-v1",
        // The key of a different model: the recording is out of date for the recorded model.
        request_key: summaryRequestKey(fixture, fixture.id === "goodbye-end" ? "other/model" : SUMMARY_MODEL),
        recorded_at: "2026-12-28T12:00:00.000Z",
        reply: CORRECT_SUMMARY_REPLIES[fixture.id] ?? "",
      });
    }
    const run = await runSummary(["summary", `--summary-recordings=${dir}`]);

    expect(run.code).toBe(4);
    expect(run.spy).toEqual([]);
    const out = linesOf(run.stdout);
    expect(out.some((line) => line.startsWith("fixture goodbye-end: out of date: "))).toBe(true);
    expect(out.filter((line) => line.startsWith("RESULT "))).toHaveLength(1);
  });

  async function recordLocal(): Promise<void> {
    for (const { fixture } of fixtures) {
      await writeSummaryRecording(dir, {
        version: 1,
        fixture_id: fixture.id,
        provider: "local",
        model: LOCAL_MODEL,
        prompt_version: "summary-v1",
        request_key: summaryRequestKey(fixture, LOCAL_MODEL),
        recorded_at: "2026-12-28T12:00:00.000Z",
        reply: CORRECT_SUMMARY_REPLIES[fixture.id] ?? "",
      });
    }
  }

  it("a replay of correct recordings exits 0 and prints the RESULT line of 9 passes", async () => {
    await recordLocal();
    const run = await runSummary([
      "summary",
      "--summary-provider=local",
      `--summary-model=${LOCAL_MODEL}`,
      `--summary-recordings=${dir}`,
    ]);

    expect(run.code).toBe(0);
    expect(linesOf(run.stdout)).toContain(allPass("local", LOCAL_MODEL));
  });

  it.each([
    ["provider", ["--summary-provider=groq", `--summary-model=${LOCAL_MODEL}`]],
    ["model", ["--summary-provider=local", "--summary-model=other-model"]],
  ])("a replay of recordings of another %s gives exit 4 and names each file", async (_name, options) => {
    await recordLocal();
    const run = await runSummary(["summary", ...options, `--summary-recordings=${dir}`]);

    expect(run.code).toBe(4);
    const refused = linesOf(run.stdout).filter((line) => line.includes(": recording of another run: "));
    expect(refused).toHaveLength(9);
    expect(refused[0]).toContain(path.join(dir, "cancel-order.json"));
    expect(linesOf(run.stdout).filter((line) => line.startsWith("RESULT "))).toEqual([]);
  });

  it("a bad --fixtures folder gives exit 1", async () => {
    await writeFile(path.join(dir, "broken.json"), "[", "utf8");
    const run = await runSummary(["summary", "--fixtures=.", `--summary-recordings=${path.join(dir, "rec")}`], { cwd: dir });

    expect(run.code).toBe(1);
    expect(run.stderr.join("\n")).toContain("broken.json");
    expect(run.stdout).toEqual([]);
  });

  it("summary --nothing gives exit 2 and the Unknown option text with the usage text", async () => {
    const run = await runSummary(["summary", "--nothing"]);

    expect(run.code).toBe(2);
    expect(run.stderr).toEqual([`Unknown option "--nothing".\n\n${CLI_USAGE}`]);
  });
});

describe("parseSummaryArgs", () => {
  it("gives the defaults", () => {
    expect(parseSummaryArgs(["summary"])).toEqual({
      fixtures: null,
      summaryRecordings: null,
      summaryModel: null,
      summaryProvider: "groq",
      live: false,
      keyEnv: "GROQ_API_KEY_2",
      problem: null,
    });
  });

  it("reads all 6 options and ignores '--'", () => {
    expect(
      parseSummaryArgs([
        "--",
        "summary",
        "--fixtures=fx",
        "--summary-recordings=rec",
        "--summary-provider=local",
        `--summary-model=${LOCAL_MODEL}`,
        "--live",
        "--key-env=OTHER_KEY",
      ]),
    ).toEqual({
      fixtures: "fx",
      summaryRecordings: "rec",
      summaryModel: LOCAL_MODEL,
      summaryProvider: "local",
      live: true,
      keyEnv: "OTHER_KEY",
      problem: null,
    });
  });

  it.each([
    [["--fixtures="], "The --fixtures option needs a path."],
    [["--summary-recordings="], "The --summary-recordings option needs a path."],
    [["--summary-model="], "The --summary-model option needs a model."],
    [["--summary-provider=openai"], "The --summary-provider option needs groq or local."],
    [["--key-env="], "The --key-env option needs a name."],
    [["--verbose"], 'Unknown option "--verbose".'],
    [["now"], 'Unexpected argument "now".'],
    [["--summary-provider=local"], "The --summary-provider=local option needs the --summary-model=<model> option."],
    [["--key-env=", "--fixtures="], "The --key-env option needs a name."],
  ])("gives the exact problem text for %j", (args, problem) => {
    expect(parseSummaryArgs(["summary", ...args]).problem).toBe(problem);
  });
});

describe("formatSummaryPlan", () => {
  it("gives the 5 plan lines", () => {
    expect(formatSummaryPlan({ provider: "groq", model: SUMMARY_MODEL, fixtures: 9 })).toBe(
      [
        "Summary prompt version: summary-v1",
        "Summary provider: groq",
        `Summary model: ${SUMMARY_MODEL}`,
        "Summary fixtures: 9",
        "Planned summary requests of a live run: 9",
      ].join("\n"),
    );
  });
});

describe("the usage text of the summary command", () => {
  it("has 1 summary command line, the options block and the 4 path and name options", () => {
    const lines = CLI_USAGE.split("\n");
    expect(lines.filter((line) => /^\s+summary\s/.test(line))).toHaveLength(1);
    expect(CLI_USAGE).toContain("Options of the summary command:");
    for (const option of ["--fixtures=<path>", "--summary-recordings=<path>", "--summary-provider=<name>", "--summary-model=<model>"]) {
      expect(CLI_USAGE).toContain(option);
    }
  });
});

describe("the root eval launcher with the summary command", () => {
  it(
    "exits 0 and prints the not-run line with no key variable",
    async () => {
      const rec = await mkdtemp(path.join(tmpdir(), "amadeus-cli-summary-launcher-"));
      try {
        const env: NodeJS.ProcessEnv = { ...process.env };
        for (const name of ["GROQ_API_KEY", "GROQ_API_KEY_2", "GROQ_API_KEY_3", "LOCAL_LLM_BASE_URL"]) {
          delete env[name];
        }
        const result = spawnSync(process.execPath, [LAUNCHER, "summary", `--summary-recordings=${rec}`], {
          cwd: REPO_DIR,
          env,
          encoding: "utf8",
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain(SUMMARY_NOT_RUN_LINE);
        expect(await filesIn(rec)).toEqual([]);
      } finally {
        await rm(rec, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
