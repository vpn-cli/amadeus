import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import { afterAll, describe, expect, it } from "vitest";
import { CLI_EXIT_OK, CLI_EXIT_RECORD_REFUSED, type CliIo, runCli } from "../cli.js";
import type { RecordLive } from "../cli-shared.js";
import { DEFAULT_PERSONAS_DIR, loadPersonas } from "./persona-loader.js";
import { callerRecordingsOfOtherProvider } from "./record-calls.js";
import { callerRecordingFileFor } from "./record-replay.js";
import { GOOD_CALL_SCRIPTS, recordCallsToDir, scriptedAgents, scriptedCaller } from "./testing.js";

/**
 * Locked test of run 20261228-1940-crfix, subtask S4. A live record run of the simulated caller does
 * not overwrite or reuse a caller recording that another caller provider made. A caller recording
 * with no provider field counts as groq. The limit read, the agents and the callers are scripted (the
 * pattern of cli-caller-record.local.test.ts): no key, no network. Each test writes only below a
 * temporary directory.
 */

const LOCAL_MODEL = "qwen3-4b-instruct-2507";
const OTHER_LOCAL_MODEL = "qwen3-8b-instruct";
const KEY = "test-text-not-a-key-cli-caller-record-provider";
const IDS = ["changes-order-second-id", "impatient-arrival-time"];
const RECORDED_ID = "impatient-arrival-time";
const PROVIDER_LINE = '  "provider": "local",';
const MANY_CALLS_MS = 120_000;

/** The refusal line names both providers: the provider of the caller recordings and the provider of the run. */
function refusalLine(callerDir: string, ids: readonly string[], provider: "groq" | "local"): string {
  const recordedBy = provider === "groq" ? "local" : "groq";
  return `The caller recording directory ${callerDir} has caller recordings of the caller provider ${recordedBy} for these personas: ${ids.join(", ")}. A record run with the caller provider ${provider} does not overwrite or reuse them. Give a separate directory with --caller-recordings=<path>. No request was sent.`;
}

/** Scripted live parts: the agent limit, the scripted agents, a scripted groq caller and a scripted local caller. */
function scriptedLive(): {
  readonly io: Partial<CliIo>;
  readonly reads: string[];
  readonly localCallers: () => number;
  readonly groqCallers: () => number;
} {
  const reads: string[] = [];
  let localCallers = 0;
  let groqCallers = 0;
  const recordLive: RecordLive = {
    pacing: "virtual",
    readRemainingRequests: async ({ model }) => {
      reads.push(model);
      return 1000;
    },
    createAdapters: ({ scenarioId }) => scriptedAgents(GOOD_CALL_SCRIPTS[scenarioId]?.agent ?? []),
    close: async () => {},
  };
  return {
    reads,
    localCallers: () => localCallers,
    groqCallers: () => groqCallers,
    io: {
      env: { GROQ_API_KEY_2: KEY, LOCAL_LLM_BASE_URL: "http://127.0.0.1:8081/v1" },
      now: () => new Date("2026-12-28T12:00:00.000Z"),
      sleep: async () => {},
      recordLive,
      createCallerAdapter: (options): LlmAdapter => {
        groqCallers += 1;
        return scriptedCaller(GOOD_CALL_SCRIPTS[options.personaId]?.caller ?? [null], options.config.model);
      },
      createLocalCallerAdapter: (options): LlmAdapter => {
        localCallers += 1;
        return scriptedCaller(GOOD_CALL_SCRIPTS[options.personaId]?.caller ?? [null], options.config.model);
      },
    },
  };
}

async function cli(argv: readonly string[], cwd: string, extra: Partial<CliIo>) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(argv, {
    stdout: (text) => stdout.push(...text.split("\n")),
    stderr: (text) => stderr.push(...text.split("\n")),
    cwd,
    env: {},
    ...extra,
  });
  return { code, stdout, stderr };
}

const temps: string[] = [];

/** A temp root with a persona folder that holds the 2 personas of IDS. */
async function tempRoot(): Promise<{ readonly root: string; readonly personasDir: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "amadeus-evals-caller-provider-"));
  temps.push(root);
  const personasDir = path.join(root, "personas");
  await mkdir(personasDir, { recursive: true });
  for (const id of IDS) {
    await copyFile(path.join(DEFAULT_PERSONAS_DIR, `${id}.json`), path.join(personasDir, `${id}.json`));
  }
  return { root, personasDir };
}

async function filesOf(dir: string): Promise<Record<string, string>> {
  if (!existsSync(dir)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const name of (await readdir(dir)).sort()) {
    out[name] = await readFile(path.join(dir, name), "utf8");
  }
  return out;
}

afterAll(async () => {
  for (const dir of temps) {
    await rm(dir, { recursive: true, force: true });
  }
});

const localArgs = (model: string = LOCAL_MODEL): string[] => ["--caller-provider=local", `--caller-model=${model}`];
const recordArgs = (personasDir: string, callerDir: string): string[] => [
  "record",
  "--caller",
  "--live",
  `--personas=${personasDir}`,
  `--caller-recordings=${callerDir}`,
];

describe("record --caller --live with caller recordings of another caller provider", () => {
  it(
    "(a) a local run refuses a folder with a groq caller recording: exit 7, 1 line, no request, no change",
    async () => {
      const { root, personasDir } = await tempRoot();
      const callerDir = path.join(root, "caller-groq");
      const script = GOOD_CALL_SCRIPTS[RECORDED_ID];
      expect(script).toBeDefined();
      await recordCallsToDir({ callerRecordingsDir: callerDir, personasDir, scripts: { [RECORDED_ID]: script! } });
      const before = await filesOf(callerDir);
      expect(Object.keys(before)).toEqual([`${RECORDED_ID}.json`]);
      expect(before[`${RECORDED_ID}.json`]).not.toContain('"provider"');
      const live = scriptedLive();

      const run = await cli([...recordArgs(personasDir, callerDir), ...localArgs()], root, live.io);

      expect(run.code).toBe(CLI_EXIT_RECORD_REFUSED);
      expect(run.stderr).toEqual([refusalLine(callerDir, [RECORDED_ID], "local")]);
      expect(run.stdout.some((line) => line.startsWith("Wrote the caller recording"))).toBe(false);
      expect(live.reads).toEqual([]);
      expect(live.localCallers()).toBe(0);
      expect(live.groqCallers()).toBe(0);
      expect(await filesOf(callerDir)).toEqual(before);
    },
    MANY_CALLS_MS,
  );

  it(
    "(b) a groq run refuses a folder with a local caller recording: exit 7, 1 line with the provider groq",
    async () => {
      const { root, personasDir } = await tempRoot();
      const callerDir = path.join(root, "caller-local");
      const script = GOOD_CALL_SCRIPTS[RECORDED_ID];
      expect(script).toBeDefined();
      await recordCallsToDir({
        callerRecordingsDir: callerDir,
        personasDir,
        scripts: { [RECORDED_ID]: script! },
        change: (recording) => ({ ...recording, provider: "local" }),
      });
      const before = await filesOf(callerDir);
      expect(before[`${RECORDED_ID}.json`]?.split("\n")).toContain(PROVIDER_LINE);
      const live = scriptedLive();

      const run = await cli(recordArgs(personasDir, callerDir), root, live.io);

      expect(run.code).toBe(CLI_EXIT_RECORD_REFUSED);
      expect(run.stderr).toEqual([refusalLine(callerDir, [RECORDED_ID], "groq")]);
      expect(live.reads).toEqual([]);
      expect(live.localCallers()).toBe(0);
      expect(live.groqCallers()).toBe(0);
      expect(await filesOf(callerDir)).toEqual(before);
    },
    MANY_CALLS_MS,
  );

  it(
    "(c) a local run into an empty folder writes the provider local, and a second equal run needs no request",
    async () => {
      const { root, personasDir } = await tempRoot();
      const callerDir = path.join(root, "caller-local-new");
      const live = scriptedLive();

      const first = await cli([...recordArgs(personasDir, callerDir), ...localArgs()], root, live.io);

      expect(first.code).toBe(CLI_EXIT_OK);
      expect(first.stdout.filter((line) => line.startsWith("Wrote the caller recording"))).toHaveLength(IDS.length);
      expect(live.localCallers()).toBe(IDS.length);
      expect(live.groqCallers()).toBe(0);
      const written = await filesOf(callerDir);
      expect(Object.keys(written)).toEqual(IDS.map((id) => `${id}.json`));
      for (const text of Object.values(written)) {
        expect(text.split("\n")).toContain(PROVIDER_LINE);
      }

      const again = scriptedLive();
      const second = await cli([...recordArgs(personasDir, callerDir), ...localArgs()], root, again.io);

      expect(second.code).toBe(CLI_EXIT_OK);
      expect(second.stdout).toContain("No record request is necessary.");
      expect(second.stderr).toEqual([]);
      expect(again.localCallers()).toBe(0);
      expect(await filesOf(callerDir)).toEqual(written);
    },
    MANY_CALLS_MS,
  );

  it(
    "(e) a run of the same provider with another caller model is not refused, and writes again",
    async () => {
      const { root, personasDir } = await tempRoot();
      const callerDir = path.join(root, "caller-local-model");
      expect((await cli([...recordArgs(personasDir, callerDir), ...localArgs()], root, scriptedLive().io)).code).toBe(CLI_EXIT_OK);

      const live = scriptedLive();
      const other = await cli([...recordArgs(personasDir, callerDir), ...localArgs(OTHER_LOCAL_MODEL)], root, live.io);

      expect(other.code).toBe(CLI_EXIT_OK);
      expect(other.stdout.filter((line) => line.startsWith("Wrote the caller recording"))).toHaveLength(IDS.length);
      expect(live.localCallers()).toBe(IDS.length);
      for (const text of Object.values(await filesOf(callerDir))) {
        expect(text.split("\n")).toContain(PROVIDER_LINE);
        expect(text).toContain(OTHER_LOCAL_MODEL);
      }
    },
    MANY_CALLS_MS,
  );

  it(
    "(f) a groq run into an empty folder writes no provider line, and a second groq run needs no request",
    async () => {
      const { root, personasDir } = await tempRoot();
      const callerDir = path.join(root, "caller-groq-new");
      const live = scriptedLive();

      const first = await cli(recordArgs(personasDir, callerDir), root, live.io);

      expect(first.code).toBe(CLI_EXIT_OK);
      expect(live.groqCallers()).toBe(IDS.length);
      const written = await filesOf(callerDir);
      expect(Object.keys(written)).toEqual(IDS.map((id) => `${id}.json`));
      for (const text of Object.values(written)) {
        expect(text).not.toContain('"provider"');
      }

      const second = await cli(recordArgs(personasDir, callerDir), root, scriptedLive().io);
      expect(second.code).toBe(CLI_EXIT_OK);
      expect(second.stdout).toContain("No record request is necessary.");
      expect(await filesOf(callerDir)).toEqual(written);
    },
    MANY_CALLS_MS,
  );
});

describe("callerRecordingsOfOtherProvider", () => {
  it(
    "(d) gives the persona IDs with a valid caller recording of another provider, in the input sequence",
    async () => {
      const { root, personasDir } = await tempRoot();
      const loaded = await loadPersonas(personasDir);
      expect(loaded.map((entry) => entry.persona.id)).toEqual(IDS);

      const missingDir = path.join(root, "caller-missing");
      expect(await callerRecordingsOfOtherProvider(loaded, missingDir, "local")).toEqual([]);
      expect(await callerRecordingsOfOtherProvider(loaded, missingDir, "groq")).toEqual([]);

      const badDir = path.join(root, "caller-bad");
      await mkdir(badDir, { recursive: true });
      for (const entry of loaded) {
        await writeFile(callerRecordingFileFor(entry.file, badDir), "{ not json", "utf8");
      }
      expect(await callerRecordingsOfOtherProvider(loaded, badDir, "local")).toEqual([]);
      expect(await callerRecordingsOfOtherProvider(loaded, badDir, "groq")).toEqual([]);

      const groqDir = path.join(root, "caller-groq");
      await recordCallsToDir({ callerRecordingsDir: groqDir, personasDir, scripts: GOOD_CALL_SCRIPTS });
      expect(await callerRecordingsOfOtherProvider(loaded, groqDir, "groq")).toEqual([]);
      expect(await callerRecordingsOfOtherProvider(loaded, groqDir, "local")).toEqual(IDS);

      const oneDir = path.join(root, "caller-one");
      const script = GOOD_CALL_SCRIPTS[RECORDED_ID];
      expect(script).toBeDefined();
      await recordCallsToDir({ callerRecordingsDir: oneDir, personasDir, scripts: { [RECORDED_ID]: script! } });
      expect(await callerRecordingsOfOtherProvider(loaded, oneDir, "local")).toEqual([RECORDED_ID]);

      const localDir = path.join(root, "caller-local");
      await recordCallsToDir({
        callerRecordingsDir: localDir,
        personasDir,
        scripts: GOOD_CALL_SCRIPTS,
        change: (recording) => ({ ...recording, provider: "local" }),
      });
      expect(await callerRecordingsOfOtherProvider(loaded, localDir, "local")).toEqual([]);
      expect(await callerRecordingsOfOtherProvider(loaded, localDir, "groq")).toEqual(IDS);
    },
    MANY_CALLS_MS,
  );
});
