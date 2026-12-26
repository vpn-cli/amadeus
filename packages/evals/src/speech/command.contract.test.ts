// Locked contract test of run 20261224-0232-speech, subtask S5. The verifier wrote it before the code.
// Do not change this file. It tests the rules K-1 to K-12 of the plan on the small set with fake adapters.
// No test makes a live call: the live mode gets fake clients, or `env: {}` with the default clients.
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FakeSttAdapter } from "@amadeus/server/src/adapters/fakes/fake-stt.js";
import { FakeTtsAdapter } from "@amadeus/server/src/adapters/fakes/fake-tts.js";
import { AdapterError } from "@amadeus/server/src/adapters/types.js";
import { NodeTimerScheduler } from "@amadeus/server/src/runtime/timers.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SttClipTranscriber, TtsTextSynthesizer } from "./adapter-clients.js";
import { runSpeechCommand, SPEECH_USAGE, type SpeechCommandDeps } from "./command.js";
import type { SpeechLiveClients } from "./providers.js";
import { makeTempSpeechSet, type TempSpeechSet } from "./testing.js";
import { readTranscriptCache, transcriptCacheFile, writeTranscriptCache } from "./transcript-cache.js";

const TARGET = { stt: { provider: "fake-stt", model: "m1" }, tts: { provider: "fake-tts", model: "v1" } } as const;
const NOW = "2026-12-24T02:32:00.000Z";
const COMMITTED_REPORT = fileURLToPath(new URL("../../../../docs/speech-report.md", import.meta.url));

// The STT texts in the sequence of the run: clean (bench-01, human-1, human-2), white-10db (the same 3 clips), rt-1.
const TEXTS = ["Check order 1042.", "What time is it?", "Thanks.", "Check order 1 0 4 2", "What time is", "", "Order 1043 is here"];

// The hand calculation (plan-exact-forms.txt, section 6). The reference words: "Check order 1042" 3,
// "What time is it?" 4, "Thanks." 1, so N = 3 + 4 + 1 = 8 words for each condition.
// clean: 0 errors. Transcript ID 1042 correct (1/1). The app gets 1042 (1/1). The 2 clips with no ID give no ID (0/2).
// white-10db: errors 0 + 1 + 1 = 2 ("What time is" has 1 deletion, the empty text has 1 deletion), 2/8 = 25.0%.
//   "1 0 4 2" gives the transcript ID 1042 (1/1), and the app joins the digit groups to 1042 (G27, 1/1).
// round trip: N = 4 ("Order 1042 is here."), 1 substitution (1043), 1/4 = 25.0%. The ID is wrong (1/1), the app ID is not correct (0/1).
const CLEAN_ROW = "| clean | 3 | 0.0% (0/8 words) | 1/1 (100.0%) | 0/1 | 0/1 | 1/1 (100.0%) | 0/2 | 0/2 |";
const WHITE_ROW = "| white-10db | 3 | 25.0% (2/8 words) | 1/1 (100.0%) | 0/1 | 0/1 | 1/1 (100.0%) | 0/2 | 0/2 |";
const ROUND_TRIP_ROW = "| 1 | 25.0% (1/4 words) | 0/1 (0.0%) | 1/1 | 0/1 | 0/1 (0.0%) | n/a | n/a |";
const NOT_COMPLETE_WHITE_ROW =
  "| white-10db | 2 of 3 | not complete | not complete | not complete | not complete | not complete | not complete | not complete |";
const PLAN_LINE = "- Transcriptions: 7 (6 clips, 1 round-trip rows). In the cache: 0 of 7.";

/** Fake clients on the fake adapters of the server, through the adapter clients of subtask S1. */
class FakeClients {
  readonly scheduler = new NodeTimerScheduler();
  readonly stt: FakeSttAdapter;
  readonly tts: FakeTtsAdapter;
  creates = 0;
  closes = 0;
  readonly paces: number[] = [];

  constructor(turns: readonly { readonly text: string; readonly error?: AdapterError }[] = TEXTS.map((text) => ({ text }))) {
    this.stt = new FakeSttAdapter({ scheduler: this.scheduler, defaultLatencyMs: 0, turns });
    this.tts = new FakeTtsAdapter({ scheduler: this.scheduler, defaultFirstAudioLatencyMs: 0, defaultDurationMs: 100 });
  }

  readonly create = async (
    env: Readonly<Record<string, string | undefined>>,
    options: { readonly pace: number },
  ): Promise<SpeechLiveClients> => {
    void env;
    this.creates += 1;
    this.paces.push(options.pace);
    const transcriber = new SttClipTranscriber(this.stt, { pace: options.pace });
    const synthesizer = new TtsTextSynthesizer(this.tts);
    return {
      transcriber,
      synthesizer,
      close: async () => {
        this.closes += 1;
        await transcriber.close();
        await synthesizer.close();
      },
    };
  };

  get sttTurns(): number {
    return this.stt.sessions.reduce((sum, session) => sum + session.startedTurnIds.length, 0);
  }

  get ttsTurns(): number {
    return this.tts.sessions.reduce((sum, session) => sum + session.startedTurnIds.length, 0);
  }
}

interface CommandRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutLines: readonly string[];
  readonly stderrLines: readonly string[];
  readonly writes: readonly { readonly file: string; readonly text: string }[];
  /** The stdout text at the time of each `createClients` call. */
  readonly stdoutAtCreate: readonly string[];
}

const noClients = async (): Promise<SpeechLiveClients> => {
  throw new Error("This command must not make a client.");
};

describe("runSpeechCommand (contract)", () => {
  let dir: string;
  let small: TempSpeechSet;
  let cacheDir: string;
  let cacheFile: string;
  const others: TempSpeechSet[] = [];

  async function run(
    argv: readonly string[],
    options: {
      readonly set?: TempSpeechSet;
      readonly env?: Readonly<Record<string, string | undefined>>;
      readonly createClients?: SpeechCommandDeps["createClients"] | "default";
    } = {},
  ): Promise<CommandRun> {
    const set = options.set ?? small;
    const stdout: string[] = [];
    const stderr: string[] = [];
    const writes: { file: string; text: string }[] = [];
    const stdoutAtCreate: string[] = [];
    const create = options.createClients ?? noClients;
    const deps: SpeechCommandDeps = {
      env: options.env ?? {},
      writeFile: async (file, text) => {
        writes.push({ file, text });
      },
      signal: new AbortController().signal,
      now: () => NOW,
      target: TARGET,
      setFile: set.file,
      rootDir: set.root,
      cacheDir,
      reportPath: path.join(dir, "docs", "speech-report.md"),
      ...(create === "default"
        ? {}
        : {
            createClients: async (env: Readonly<Record<string, string | undefined>>, clientOptions: { readonly pace: number }) => {
              stdoutAtCreate.push(stdout.join("\n"));
              return create(env, clientOptions);
            },
          }),
    };
    const code = await runSpeechCommand(
      argv,
      { stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text) },
      deps,
    );
    const out = stdout.join("\n");
    const err = stderr.join("\n");
    return { code, stdout: out, stderr: err, stdoutLines: out.split("\n"), stderrLines: err.split("\n"), writes, stdoutAtCreate };
  }

  async function cacheEntries(): Promise<number> {
    return (await readTranscriptCache(cacheFile))?.entries.length ?? 0;
  }

  /** Records the full cache of the small set with the fake clients. */
  async function recordFull(): Promise<FakeClients> {
    const clients = new FakeClients();
    const result = await run(["--live", "--pace=0"], { createClients: clients.create });
    expect(result.code).toBe(0);
    expect(await cacheEntries()).toBe(7);
    return clients;
  }

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-speech-command-contract-"));
    small = await makeTempSpeechSet();
    cacheDir = path.join(dir, "transcripts");
    cacheFile = transcriptCacheFile("fake-stt", "m1", cacheDir);
  });

  afterEach(async () => {
    await small.cleanup();
    for (const other of others.splice(0)) {
      await other.cleanup();
    }
    await rm(dir, { recursive: true, force: true });
  });

  it("contract: records with the fake adapters, replays with no key, and gives the rows of the hand calculation", async () => {
    const clients = new FakeClients();
    const live = await run(["--live", "--pace=0"], { createClients: clients.create });
    expect(live.code).toBe(0);
    expect(clients.creates).toBe(1);
    expect(clients.paces).toEqual([0]);
    expect(clients.closes).toBe(1);
    expect(await cacheEntries()).toBe(7);
    expect(clients.tts.sessions[0]?.pushedTexts).toContain("Order 1 0 4 2 is here.");
    expect(clients.sttTurns).toBe(7);

    const replay = await run(["--write"], { env: {}, createClients: noClients });
    expect(replay.code).toBe(0);
    expect(replay.writes.length).toBe(1);
    const report = replay.writes[0]?.text ?? "";
    expect(replay.writes[0]?.file).toBe(path.join(dir, "docs", "speech-report.md"));
    const lines = report.split("\n");
    expect(lines).toContain(CLEAN_ROW);
    expect(lines).toContain(WHITE_ROW);
    expect(lines).toContain(ROUND_TRIP_ROW);
    expect(report).toContain("Transcripts in the cache: 7 of 7.");
    expect(replay.stdoutLines.some((line) => line.startsWith("Wrote ") && line.endsWith("speech-report.md."))).toBe(true);
  });

  it("contract: --plan prints the plan and makes no client", async () => {
    const result = await run(["--plan"], { env: { DEEPGRAM_API_KEY: "must-not-be-read" }, createClients: noClients });
    expect(result.code).toBe(0);
    expect(result.stdoutLines).toContain(PLAN_LINE);
    expect(result.stdoutLines).toContain("- Audio of the clips: 0.13 min.");
    expect(result.stdoutLines).toContain("- TTS requests: 1. TTS characters: 22.");
    expect(result.stdoutAtCreate.length).toBe(0);
    expect(result.writes.length).toBe(0);
    expect(existsSync(cacheDir)).toBe(false);
  });

  it("contract: --live prints the plan before the first provider call, and a second --live run makes no client", async () => {
    const clients = new FakeClients();
    const live = await run(["--live", "--pace=0"], { createClients: clients.create });
    expect(live.code).toBe(0);
    expect(live.stdoutAtCreate.length).toBe(1);
    expect((live.stdoutAtCreate[0] ?? "").split("\n")).toContain(PLAN_LINE);

    const second = new FakeClients();
    const again = await run(["--live", "--pace=0"], { createClients: second.create });
    expect(again.code).toBe(0);
    expect(again.stdout).toContain("Transcriptions: 0");
    expect(second.creates).toBe(0);
    expect(second.sttTurns).toBe(0);
    expect(second.ttsTurns).toBe(0);
    expect(await cacheEntries()).toBe(7);
  });

  it("contract: --live with no API key gives exit code 3 and makes no cache file", async () => {
    const result = await run(["--live"], { env: {}, createClients: "default" });
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("DEEPGRAM_API_KEY");
    expect(result.stdoutLines).toContain(PLAN_LINE);
    expect(existsSync(cacheFile)).toBe(false);
    expect(existsSync(cacheDir) ? readdirSync(cacheDir) : []).toEqual([]);
  });

  it("contract: a provider error gives exit code 3, keeps the earlier entries, and closes the clients one time", async () => {
    const error = new AdapterError({ stage: "stt", code: "stt_error", message: "test", retryable: true });
    const clients = new FakeClients([{ text: TEXTS[0] ?? "" }, { text: TEXTS[1] ?? "" }, { text: "", error }, { text: "x" }]);
    const result = await run(["--live", "--pace=0"], { createClients: clients.create });
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("Live run stopped:");
    expect(await cacheEntries()).toBe(2);
    expect(result.writes.length).toBe(0);
    expect(clients.closes).toBe(1);
  });

  it("contract: --limit stops the live run after n new transcripts", async () => {
    const clients = new FakeClients();
    const result = await run(["--live", "--pace=0", "--limit=2"], { createClients: clients.create });
    expect(result.code).toBe(4);
    expect(await cacheEntries()).toBe(2);
    expect(clients.sttTurns).toBe(2);
    expect(clients.ttsTurns).toBe(0);
    expect(clients.closes).toBe(1);
  });

  it("contract: a replay with no cache gives exit code 4 and the not-run report", async () => {
    const result = await run([], { createClients: noClients });
    expect(result.code).toBe(4);
    expect(result.stdoutLines).toContain("The speech set was not run.");
    expect(result.stderrLines).toContain("Not in the cache: 7 of 7 transcripts.");
    expect(result.writes.length).toBe(0);
    expect(existsSync(cacheDir)).toBe(false);
  });

  it("contract: an absent entry gives exit code 4 and no score for its condition", async () => {
    await recordFull();
    const cache = await readTranscriptCache(cacheFile);
    if (cache === null) {
      throw new Error("The record made no cache file.");
    }
    await writeTranscriptCache(cacheFile, {
      ...cache,
      entries: cache.entries.filter((entry) => !(entry.conditionId === "white-10db" && entry.itemId === "human-1")),
    });

    const result = await run([], { createClients: noClients });
    expect(result.code).toBe(4);
    expect(result.stderrLines).toContain("Not in the cache: 1 of 7 transcripts.");
    expect(result.stderrLines).toContain("- white-10db / human-1 (absent)");
    expect(result.stdoutLines).toContain(NOT_COMPLETE_WHITE_ROW);
    expect(result.stdoutLines).toContain(CLEAN_ROW);
    expect(result.stdoutLines).not.toContain(WHITE_ROW);
  });

  it("contract: an out-of-date entry gives exit code 4", async () => {
    await recordFull();
    const padded = await makeTempSpeechSet((set) => {
      set.padMs = 300;
    });
    others.push(padded);
    const result = await run([], { set: padded, createClients: noClients });
    expect(result.code).toBe(4);
    expect(result.stderrLines).toContain("Not in the cache: 6 of 7 transcripts.");
    expect(result.stderrLines.some((line) => line.startsWith("- ") && line.endsWith("(out_of_date)"))).toBe(true);
  });

  it("contract: a cache file that is not valid gives exit code 5, and a set that is not valid gives exit code 1", async () => {
    await recordFull();
    await writeFile(cacheFile, "{}\n", "utf8");
    const badCache = await run([], { createClients: noClients });
    expect(badCache.code).toBe(5);
    expect(badCache.stdoutLines.filter((line) => line.startsWith("|"))).toEqual([]);

    await rm(cacheFile, { force: true });
    const badSet = await makeTempSpeechSet((set) => {
      set.padMs = -1;
    });
    others.push(badSet);
    const invalid = await run([], { set: badSet, createClients: noClients });
    expect(invalid.code).toBe(1);
    expect(invalid.stdoutLines.filter((line) => line.startsWith("|"))).toEqual([]);
  });

  it("contract: a command line that is not correct gives exit code 2 and the usage", async () => {
    expect(SPEECH_USAGE.startsWith("Usage: pnpm eval:speech [options]")).toBe(true);
    for (const option of ["--live", "--plan", "--write", "--pace", "--limit", "--help"]) {
      expect(SPEECH_USAGE).toContain(option);
    }
    const bad = [
      ["--bogus"],
      ["--plan", "--live"],
      ["--plan", "--write"],
      ["--pace=0"],
      ["--limit=2"],
      ["--live", "--pace=-1"],
      ["--live", "--pace=x"],
      ["--live", "--limit=0"],
      ["--live", "--limit=1.5"],
    ];
    for (const argv of bad) {
      const clients = new FakeClients();
      const result = await run(argv, { createClients: clients.create });
      expect({ argv, code: result.code }).toEqual({ argv, code: 2 });
      expect(result.stderr).toContain(SPEECH_USAGE);
      expect(clients.creates).toBe(0);
    }
    const help = await run(["--help"], { createClients: noClients });
    expect(help.code).toBe(0);
    expect(help.stdout.startsWith("Usage: pnpm eval:speech [options]")).toBe(true);
    const dashDash = await run(["--", "--plan"], { createClients: noClients });
    expect(dashDash.code).toBe(0);
  });

  it(
    "contract: the committed report is the report of the committed cache",
    async () => {
      const stdout: string[] = [];
      const writes: string[] = [];
      await runSpeechCommand(
        [],
        { stdout: (text) => stdout.push(text), stderr: () => {} },
        {
          env: {},
          writeFile: async (file) => {
            writes.push(file);
          },
          createClients: noClients,
        },
      );
      const committed = (await readFile(COMMITTED_REPORT, "utf8")).replace(/\r\n/g, "\n");
      expect(`${stdout.join("\n")}\n`).toBe(committed);
      expect(writes).toEqual([]);
    },
    120_000,
  );
});
