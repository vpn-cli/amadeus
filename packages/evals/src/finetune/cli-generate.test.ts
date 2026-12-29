import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { AdapterError } from "@amadeus/server/src/adapters/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { callerOutput } from "../caller/testing.js";
import { reply } from "../report/testing.js";
import { resolveToolProfile } from "../runner/tool-profile.js";
import { runFinetuneCli } from "./cli.js";
import type { LiveAdapterOptions } from "./live-adapters.js";
import { parseDialogRecord, sourceProblem } from "./record.js";
import { call, scriptedModel, testPersona } from "./testing.js";

const TEST_KEY = "test-key-not-real";
const ENV = { GROQ_API_KEY_2: TEST_KEY, LOCAL_LLM_BASE_URL: "http://127.0.0.1:1" };
const TOOL = call("get_order_status", { order_id: "7301" });
const ANSWER = reply("Your desk lamp arrives on Friday.");
const ASK = reply(callerOutput("Where is my order 7301?"));
const DONE = reply(callerOutput(null));

function limitError(message: string): ScriptedLlmResponse {
  return {
    kind: "error",
    error: new AdapterError({ stage: "llm", code: "llm_rate_limit", message, retryable: false, statusCode: 429 }),
  };
}

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "finetune-generate-"));
  await mkdir(path.join(dir, "personas", "order-status"), { recursive: true });
  for (const id of ["train-one", "train-two"]) {
    await writeFile(
      path.join(dir, "personas", "order-status", `${id}.json`),
      JSON.stringify(testPersona({ id, title: `Title ${id}`, goal: `Goal ${id}` })),
    );
  }
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface RunResult {
  readonly code: number;
  readonly out: string;
  readonly err: string;
  readonly created: readonly LiveAdapterOptions[];
  readonly requests: { readonly teacher: number; readonly caller: number };
  readonly sleeps: readonly number[];
}

async function run(
  args: readonly string[],
  teacher: readonly ScriptedLlmResponse[] = [],
  caller: readonly ScriptedLlmResponse[] = [],
  env: Readonly<Record<string, string>> = ENV,
): Promise<RunResult> {
  const out: string[] = [];
  const err: string[] = [];
  const created: LiveAdapterOptions[] = [];
  const sleeps: number[] = [];
  let clock = 0;
  const models = new Map<string, ReturnType<typeof scriptedModel>>();
  const code = await runFinetuneCli(["generate", "--personas=personas", "--out=records", ...args], {
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    cwd: dir,
    env,
    pacing: "virtual",
    now: () => "2026-12-29T10:00:00.000Z",
    clock: () => clock,
    sleep: (ms) => {
      sleeps.push(ms);
      clock += ms;
      return Promise.resolve();
    },
    createAdapter: (options) => {
      created.push(options);
      const role = created.length === 1 ? "teacher" : "caller";
      const model = scriptedModel(options.model, role === "teacher" ? teacher : caller);
      models.set(role, model);
      return model;
    },
  });
  return {
    code,
    out: out.join("\n"),
    err: err.join("\n"),
    created,
    sleeps,
    requests: {
      teacher: models.get("teacher")?.recordedCalls.length ?? 0,
      caller: models.get("caller")?.recordedCalls.length ?? 0,
    },
  };
}

async function recordFiles(): Promise<string[]> {
  return (await readdir(path.join(dir, "records"), { recursive: true }).catch(() => []))
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.split(path.sep).join("/"))
    .sort();
}

describe("finetune generate", () => {
  it("prints the plan and makes no adapter without --live", async () => {
    const result = await run(["--samples=2"]);
    expect(result.code).toBe(0);
    expect(result.created).toEqual([]);
    expect(result.out).toContain("Teacher: groq openai/gpt-oss-120b (Apache-2.0)");
    expect(result.out).toContain("Dialogs: 0 done, 4 to run (2 personas, 2 per persona)");
    expect(result.out).toContain("Plan only. No request was sent.");
    expect(await recordFiles()).toEqual([]);
  });

  it("writes one record for each dialog with the full prompt, the tools and the source", async () => {
    const result = await run(["--live"], [TOOL, ANSWER, TOOL, ANSWER], [ASK, DONE, ASK, DONE]);
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(await recordFiles()).toEqual(["order-status/train-one-s1.json", "order-status/train-two-s1.json"]);
    const raw = JSON.parse(await readFile(path.join(dir, "records/order-status/train-one-s1.json"), "utf8")) as unknown;
    expect(sourceProblem(raw)).toBeNull();
    const parsed = parseDialogRecord(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const profile = resolveToolProfile({ helpSearch: true, actionTool: true }, "voice-v4");
    expect(parsed.record).toMatchObject({
      behavior: "order-status",
      end: "caller_done",
      promptVersion: "voice-v4+help-v2+action-v2",
      tools: profile.toolDefinitions,
      source: {
        teacherProvider: "groq",
        teacherModel: "openai/gpt-oss-120b",
        teacherLicence: "Apache-2.0",
        callerProvider: "local",
        callerModel: "qwen3-4b-instruct-2507",
        callerLicence: "Apache-2.0",
        date: "2026-12-29T10:00:00.000Z",
      },
    });
    expect(parsed.record.messages[0]?.content).toBe(profile.systemPrompt);
    expect(parsed.record.messages.map(({ role }) => role)).toEqual([
      "system",
      "system",
      "user",
      "assistant",
      "tool",
      "assistant",
    ]);
    expect(parsed.record.messages[4]?.content).toContain("Desk Lamp");
  });

  it("paces only the hosted requests", async () => {
    const result = await run(["--live", "--limit=1", "--interval-ms=5000"], [TOOL, ANSWER], [ASK, DONE]);
    expect(result.code).toBe(0);
    expect(result.sleeps).toEqual([5000]);
  });

  it("skips the dialogs that are done", async () => {
    await run(["--live"], [TOOL, ANSWER, TOOL, ANSWER], [ASK, DONE, ASK, DONE]);
    const result = await run(["--live"]);
    expect(result.code).toBe(0);
    expect(result.created).toEqual([]);
    expect(result.out).toContain("Dialogs: 2 done, 0 to run");
  });

  it("stops at a daily limit with no retry, prints the resume command, and continues later", async () => {
    const daily = limitError("Rate limit reached for model `m` on tokens per day (TPD): Limit 200000. Please try again in 7m.");
    const stopped = await run(["--live", "--interval-ms=0"], [TOOL, ANSWER, daily], [ASK, DONE, ASK]);
    expect(stopped.code).toBe(3);
    expect(stopped.requests).toEqual({ teacher: 3, caller: 3 });
    expect(stopped.sleeps).toEqual([]);
    expect(stopped.err).toContain("Daily limit: Rate limit reached");
    expect(stopped.out).toContain(
      "To continue, run: pnpm -C packages/evals finetune generate --personas=personas --out=records --live --interval-ms=0",
    );
    expect(await recordFiles()).toEqual(["order-status/train-one-s1.json"]);

    const resumed = await run(["--live", "--interval-ms=0"], [TOOL, ANSWER], [ASK, DONE]);
    expect(resumed.code).toBe(0);
    expect(resumed.requests).toEqual({ teacher: 2, caller: 2 });
    expect(await recordFiles()).toHaveLength(2);
  });

  it("waits and sends again after a limit per minute", async () => {
    const minute = limitError("Rate limit reached on requests per minute (RPM). Please try again in 6s.");
    const result = await run(["--live", "--limit=1", "--interval-ms=0"], [minute, TOOL, ANSWER], [ASK, DONE]);
    expect(result.code).toBe(0);
    expect(result.sleeps).toEqual([7000]);
  });

  it("writes no file for a dialog that is not complete", async () => {
    const result = await run(
      ["--live", "--interval-ms=0"],
      [TOOL, ANSWER],
      [reply("not JSON"), ASK, DONE],
    );
    expect(result.code).toBe(3);
    expect(result.out).toContain("incomplete train-one-s1:");
    expect(result.out).toContain("Result: 1 written, 1 incomplete, 0 not started");
    expect(await recordFiles()).toEqual(["order-status/train-two-s1.json"]);
  });

  it("runs a dialog that was not complete after the other dialogs in the next run", async () => {
    const bad = reply("not JSON");
    await run(["--live", "--interval-ms=0", "--limit=1"], [], [bad]);
    const next = await run(["--live", "--interval-ms=0"], [TOOL, ANSWER], [ASK, DONE, bad]);
    expect(next.out).toMatch(/written train-two-s1\nincomplete train-one-s1/);
    const last = await run(["--live"], [TOOL, ANSWER], [ASK, DONE]);
    expect(last.code).toBe(0);
    expect(await recordFiles()).toHaveLength(2);
  });

  it("keeps the reply to a goodbye sentence", async () => {
    const result = await run(
      ["--live", "--limit=1"],
      [TOOL, ANSWER, reply("You are welcome. Goodbye!")],
      [ASK, reply(callerOutput("Thanks, that's all. Goodbye.")), DONE],
    );
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    const record = JSON.parse(await readFile(path.join(dir, "records/order-status/train-one-s1.json"), "utf8")) as {
      end: string;
      messages: { content: string }[];
    };
    expect(record.end).toBe("caller_done");
    expect(record.messages.at(-1)?.content).toBe("You are welcome. Goodbye!");
  });

  it("removes a goodbye-only turn at the end, because the model does not reply to it", async () => {
    const result = await run(["--live", "--limit=1"], [TOOL, ANSWER], [ASK, reply(callerOutput("Bye.")), DONE]);
    expect(result.code).toBe(0);
    const text = await readFile(path.join(dir, "records/order-status/train-one-s1.json"), "utf8");
    expect(text).not.toContain("Bye.");
    expect(JSON.parse(text)).toMatchObject({ end: "caller_done" });
  });

  it.each([
    [["--teacher-provider=gemini", "--teacher-model=gemini-3-flash"], "Gemini API terms"],
    [["--teacher-model=llama-3.3-70b-versatile"], "name rule"],
    [["--teacher-provider=local", "--teacher-model=gemma-2-9b", "--teacher-licence=MIT"], "derivative rule"],
    [["--caller-model=ministral-8b", "--caller-licence=MIT"], "Mistral Research License"],
    [["--caller-model=my-model"], "an absent licence"],
    [["--caller-provider=groq", "--caller-model=openai/gpt-oss-120b"], "2 different models"],
    [["--caller-provider=groq"], "--caller-model"],
    [["--samples=0"], "--samples must be a whole number"],
    [["--unknown"], "Unknown option"],
  ])("refuses %j with exit code 2 and makes no adapter", async (args, message) => {
    const result = await run(["--live", ...args]);
    expect(result.code).toBe(2);
    expect(result.err).toContain(message);
    expect(result.created).toEqual([]);
  });

  it("names an absent environment variable, and never prints a key", async () => {
    const absent = await run(["--live"], [], [], {});
    expect(absent.code).toBe(2);
    expect(absent.err).toBe("The environment variable GROQ_API_KEY_2 is not set. No request was sent.");
    const leaked = await run(["--live", "--limit=1"], [limitError(`Daily limit for ${TEST_KEY}`)], [ASK]);
    expect(leaked.code).toBe(3);
    expect(`${leaked.out}${leaked.err}`).toContain("[key]");
    expect(`${leaked.out}${leaked.err}`).not.toContain(TEST_KEY);
  });
});

describe("the finetune command", () => {
  it("prints the usage, and refuses an unknown command", async () => {
    const lines: string[] = [];
    const io = { stdout: (t: string) => lines.push(t), stderr: (t: string) => lines.push(t), cwd: dir, env: {} };
    expect(await runFinetuneCli([], io)).toBe(0);
    expect(await runFinetuneCli(["toString"], io)).toBe(2);
    expect(lines[1]).toContain('Unknown command "toString".');
  });
});
