// Tests of the speech command on the small set of testing.ts. No test makes a live call: the live mode gets
// clients on the fake adapters of the server, or `env: {}` with the default clients (which stop before a socket).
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
import {
  runSpeechCommand,
  SPEECH_EXIT_INVALID_CACHE,
  SPEECH_EXIT_INVALID_SET,
  SPEECH_EXIT_LIVE_FAILED,
  SPEECH_EXIT_NO_TRANSCRIPT,
  SPEECH_EXIT_OK,
  SPEECH_EXIT_USAGE,
  SPEECH_USAGE,
  type SpeechCommandDeps,
} from "./command.js";
import { makeTempSpeechSet, type TempSpeechSet } from "./testing.js";
import { readTranscriptCache, transcriptCacheFile, writeTranscriptCache } from "./transcript-cache.js";

type Env = Readonly<Record<string, string | undefined>>;
type CreateClients = NonNullable<SpeechCommandDeps["createClients"]>;

const TARGET = { stt: { provider: "fake-stt", model: "m1" }, tts: { provider: "fake-tts", model: "v1" } } as const;
const NOW = "2026-12-24T03:00:00.000Z";
const COMMITTED_REPORT = fileURLToPath(new URL("../../../../docs/speech-report.md", import.meta.url));

// The STT texts in the sequence of the run: clean (bench-01, human-1, human-2), then white-10db (the same
// 3 clips), then the round-trip row rt-1.
const TEXTS = ["Check order 1042.", "What time is it?", "Thanks.", "Check order 1 0 4 2", "What time is", "", "Order 1043 is here"];

// The hand calculation of the small set.
// Reference words: "Check order 1042" 3, "What time is it?" 4, "Thanks." 1, so N = 3 + 4 + 1 = 8 words for each condition.
// clean: errors 0 + 0 + 0 = 0, so 0/8 = 0.0%. bench-01 has the label ID 1042: the transcript has 1042 (1/1 correct,
//   0/1 wrong, 0/1 missed), and the app function gets 1042 (1/1). human-1 and human-2 have no label ID and no ID (0/2, 0/2).
// white-10db: errors 0 + 1 + 1 = 2 ("What time is" has 1 deletion, the empty text has 1 deletion of "thanks"),
//   so 2/8 = 25.0%. "1 0 4 2" normalizes to the token 1042 (1/1 correct), and the app function joins the digit groups to 1042 (G27, 1/1 = 100.0%).
// round trip: N = 4 ("Order 1042 is here."), errors 1 (1043 for 1042), so 1/4 = 25.0%. The transcript ID 1043 is
//   wrong (0/1 correct, 1/1 wrong, 0/1 missed), and the app ID is not correct (0/1). No row without a label ID (n/a).
const CLEAN_ROW = "| clean | 3 | 0.0% (0/8 words) | 1/1 (100.0%) | 0/1 | 0/1 | 1/1 (100.0%) | 0/2 | 0/2 |";
const WHITE_ROW = "| white-10db | 3 | 25.0% (2/8 words) | 1/1 (100.0%) | 0/1 | 0/1 | 1/1 (100.0%) | 0/2 | 0/2 |";
const ROUND_TRIP_ROW = "| 1 | 25.0% (1/4 words) | 0/1 (0.0%) | 1/1 | 0/1 | 0/1 (0.0%) | n/a | n/a |";

const PLAN_LINE = "- Transcriptions: 7 (6 clips, 1 round-trip rows). In the cache: 0 of 7.";
const AUDIO_LINE = "- Audio of the clips: 0.13 min.";
const TTS_LINE = "- TTS requests: 1. TTS characters: 22.";

interface ScriptedTurn {
  readonly text: string;
  readonly error?: AdapterError;
}

/** Clients on the fake STT and TTS adapters of the server. */
class FakeClients {
  readonly scheduler = new NodeTimerScheduler();
  readonly stt: FakeSttAdapter;
  readonly tts: FakeTtsAdapter;
  creates = 0;
  closes = 0;
  readonly paces: number[] = [];

  constructor(turns: readonly ScriptedTurn[] = TEXTS.map((text) => ({ text }))) {
    this.stt = new FakeSttAdapter({ scheduler: this.scheduler, defaultLatencyMs: 0, turns });
    this.tts = new FakeTtsAdapter({ scheduler: this.scheduler, defaultFirstAudioLatencyMs: 0, defaultDurationMs: 100 });
  }

  readonly create: CreateClients = async (_env, options) => {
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

/** A `createClients` that must not be called. */
const throwingClients: CreateClients = async () => {
  throw new Error("This command must not make a client.");
};

/** An env that throws on each read, for the modes that must not read the env. */
const unreadableEnv: Env = new Proxy({} as Env, {
  get(_target, key) {
    throw new Error(`The command read the env variable ${String(key)}.`);
  },
  has(_target, key) {
    throw new Error(`The command looked for the env variable ${String(key)}.`);
  },
  ownKeys() {
    throw new Error("The command listed the env.");
  },
});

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

describe("runSpeechCommand", () => {
  let dir: string;
  let small: TempSpeechSet;
  let cacheDir: string;
  let cacheFile: string;
  let reportPath: string;
  const others: TempSpeechSet[] = [];

  async function run(
    argv: readonly string[],
    options: { readonly set?: TempSpeechSet; readonly env?: Env; readonly createClients?: CreateClients | "default" } = {},
  ): Promise<CommandRun> {
    const set = options.set ?? small;
    const stdout: string[] = [];
    const stderr: string[] = [];
    const writes: { file: string; text: string }[] = [];
    const stdoutAtCreate: string[] = [];
    const create = options.createClients ?? throwingClients;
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
      reportPath,
      ...(create === "default"
        ? {}
        : {
            createClients: async (env: Env, clientOptions: { readonly pace: number }) => {
              stdoutAtCreate.push(stdout.join("\n"));
              return create(env, clientOptions);
            },
          }),
    };
    const code = await runSpeechCommand(argv, { stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text) }, deps);
    const out = stdout.join("\n");
    const err = stderr.join("\n");
    return { code, stdout: out, stderr: err, stdoutLines: out.split("\n"), stderrLines: err.split("\n"), writes, stdoutAtCreate };
  }

  async function cacheEntryCount(): Promise<number> {
    return (await readTranscriptCache(cacheFile))?.entries.length ?? 0;
  }

  async function recordFull(): Promise<FakeClients> {
    const clients = new FakeClients();
    const result = await run(["--live", "--pace=0"], { createClients: clients.create });
    expect(result.code).toBe(SPEECH_EXIT_OK);
    expect(await cacheEntryCount()).toBe(7);
    return clients;
  }

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-speech-command-"));
    small = await makeTempSpeechSet();
    cacheDir = path.join(dir, "transcripts");
    cacheFile = transcriptCacheFile(TARGET.stt.provider, TARGET.stt.model, cacheDir);
    reportPath = path.join(dir, "docs", "speech-report.md");
  });

  afterEach(async () => {
    await small.cleanup();
    for (const other of others.splice(0)) {
      await other.cleanup();
    }
    await rm(dir, { recursive: true, force: true });
  });

  it("a replay with no cache gives exit code 4 and a report that says the speech set was not run", async () => {
    const result = await run([], { env: unreadableEnv });
    expect(result.code).toBe(SPEECH_EXIT_NO_TRANSCRIPT);
    expect(result.stdoutLines[0]).toBe("# Speech report");
    expect(result.stdoutLines).toContain("The speech set was not run.");
    expect(result.stdout).toContain("Transcripts in the cache: 0 of 7.");
    expect(result.stdout.endsWith("\n")).toBe(false);
    expect(result.stdoutLines.filter((line) => line.startsWith("|"))).toEqual([]);
    expect(result.stderrLines).toEqual([
      "Not in the cache: 7 of 7 transcripts.",
      "- clean / bench-01 (absent)",
      "- clean / human-1 (absent)",
      "- clean / human-2 (absent)",
      "- white-10db / bench-01 (absent)",
      "- white-10db / human-1 (absent)",
      "- white-10db / human-2 (absent)",
      "- tts-round-trip / rt-1 (absent)",
    ]);
    expect(result.writes).toEqual([]);
    expect(result.stdoutAtCreate).toEqual([]);
    expect(existsSync(cacheDir)).toBe(false);
  });

  it("a replay lists the first 10 misses and the count of the other misses", async () => {
    const wide = await makeTempSpeechSet((set) => {
      set.snrDb = [10, 5, 0];
    });
    others.push(wide);
    const result = await run([], { set: wide });
    expect(result.code).toBe(SPEECH_EXIT_NO_TRANSCRIPT);
    // 3 clips x 4 conditions + 1 round-trip row = 13 transcripts.
    expect(result.stderrLines[0]).toBe("Not in the cache: 13 of 13 transcripts.");
    expect(result.stderrLines.filter((line) => line.endsWith("(absent)")).length).toBe(10);
    expect(result.stderrLines.at(-1)).toBe("- and 3 more");
    expect(result.stderrLines.length).toBe(12);
  });

  it("--plan prints the plan and makes no client", async () => {
    const result = await run(["--plan"], { env: unreadableEnv });
    expect(result.code).toBe(SPEECH_EXIT_OK);
    expect(result.stdoutLines).toContain(PLAN_LINE);
    expect(result.stdoutLines).toContain(AUDIO_LINE);
    expect(result.stdoutLines).toContain(TTS_LINE);
    expect(result.stdoutLines.filter((line) => line.startsWith("|"))).toEqual([]);
    expect(result.stderr).toBe("");
    expect(result.stdoutAtCreate).toEqual([]);
    expect(result.writes).toEqual([]);
    expect(existsSync(cacheDir)).toBe(false);
  });

  it("records with the fake adapters, replays with no key, and gives the numbers of the hand calculation", async () => {
    const clients = new FakeClients();
    const live = await run(["--live", "--pace=0"], { createClients: clients.create });
    expect(live.code).toBe(SPEECH_EXIT_OK);
    expect(clients.creates).toBe(1);
    expect(clients.paces).toEqual([0]);
    expect(clients.closes).toBe(1);
    expect(clients.sttTurns).toBe(7);
    expect(path.basename(cacheFile)).toBe("fake-stt--m1.json");
    const cache = await readTranscriptCache(cacheFile);
    expect(cache?.entries.length).toBe(7);
    expect(cache?.entries.map((entry) => entry.recordedAt)).toEqual(Array.from({ length: 7 }, () => NOW));
    expect(clients.tts.sessions[0]?.pushedTexts).toContain("Order 1 0 4 2 is here.");
    // One line for each new transcript, for the person who watches the live run.
    expect(live.stdoutLines.filter((line) => line.startsWith("New transcript: ")).length).toBe(7);
    expect(live.stdoutLines).toContain('New transcript: white-10db / bench-01: "Check order 1 0 4 2"');

    const replay = await run(["--write"], { env: {}, createClients: throwingClients });
    expect(replay.code).toBe(SPEECH_EXIT_OK);
    expect(replay.stderr).toBe("");
    expect(replay.stdoutAtCreate).toEqual([]);
    expect(replay.writes.length).toBe(1);
    expect(replay.writes[0]?.file).toBe(reportPath);
    expect(replay.stdoutLines).toEqual([`Wrote ${reportPath}.`]);
    const report = replay.writes[0]?.text ?? "";
    const lines = report.split("\n");
    expect(lines).toContain("| clean | 3 | 0.0% (0/8 words) | 1/1 (100.0%) | 0/1 | 0/1 | 1/1 (100.0%) | 0/2 | 0/2 |");
    expect(lines).toContain("| white-10db | 3 | 25.0% (2/8 words) | 1/1 (100.0%) | 0/1 | 0/1 | 1/1 (100.0%) | 0/2 | 0/2 |");
    expect(lines).toContain("| 1 | 25.0% (1/4 words) | 0/1 (0.0%) | 1/1 | 0/1 | 0/1 (0.0%) | n/a | n/a |");
    expect(report).toContain("Transcripts in the cache: 7 of 7.");
    expect(report).not.toContain("The speech set was not run.");
    expect(report.endsWith("\n")).toBe(true);
  });

  it("--live prints the plan before the first provider call", async () => {
    const clients = new FakeClients();
    const live = await run(["--live", "--pace=0"], { createClients: clients.create });
    expect(live.code).toBe(SPEECH_EXIT_OK);
    expect(live.stdoutAtCreate.length).toBe(1);
    const before = (live.stdoutAtCreate[0] ?? "").split("\n");
    expect(before).toContain(PLAN_LINE);
    expect(before).toContain(AUDIO_LINE);
    expect(before).toContain(TTS_LINE);
    expect(before.some((line) => line.startsWith("New transcript: "))).toBe(false);
    // After the live run, the command prints the report of the replay.
    expect(live.stdoutLines).toContain(CLEAN_ROW);
  });

  it("a second --live run makes no client", async () => {
    await recordFull();
    const before = await readFile(cacheFile, "utf8");
    const second = new FakeClients();
    const again = await run(["--live", "--pace=0"], { createClients: second.create });
    expect(again.code).toBe(SPEECH_EXIT_OK);
    expect(again.stdout).toContain("- Transcriptions: 0 (0 clips, 0 round-trip rows). In the cache: 7 of 7.");
    expect(again.stdoutAtCreate).toEqual([]);
    expect(second.creates).toBe(0);
    expect(second.sttTurns).toBe(0);
    expect(second.ttsTurns).toBe(0);
    expect(await readFile(cacheFile, "utf8")).toBe(before);
  });

  it("--live with no API key gives exit code 3", async () => {
    const result = await run(["--live"], { env: {}, createClients: "default" });
    expect(result.code).toBe(SPEECH_EXIT_LIVE_FAILED);
    expect(result.stderr).toContain("DEEPGRAM_API_KEY");
    expect(result.stdoutLines).toContain(PLAN_LINE);
    expect(result.writes).toEqual([]);
    expect(existsSync(cacheFile)).toBe(false);
    expect(existsSync(cacheDir) ? readdirSync(cacheDir) : []).toEqual([]);
  });

  it("a provider error gives exit code 3 and keeps the earlier entries", async () => {
    const error = new AdapterError({ stage: "stt", code: "stt_error", message: "test", retryable: true });
    const clients = new FakeClients([{ text: TEXTS[0] ?? "" }, { text: TEXTS[1] ?? "" }, { text: "", error }, { text: "x" }]);
    const result = await run(["--live", "--pace=0", "--write"], { createClients: clients.create });
    expect(result.code).toBe(SPEECH_EXIT_LIVE_FAILED);
    expect(result.stderrLines.some((line) => line.startsWith("Live run stopped:"))).toBe(true);
    expect(result.writes).toEqual([]);
    expect(result.stdoutLines.filter((line) => line.startsWith("|"))).toEqual([]);
    expect(clients.closes).toBe(1);
    const cache = await readTranscriptCache(cacheFile);
    expect(cache?.entries.map((entry) => [entry.conditionId, entry.itemId, entry.transcript])).toEqual([
      ["clean", "bench-01", "Check order 1042."],
      ["clean", "human-1", "What time is it?"],
    ]);
  });

  it("a client that cannot start gives exit code 3 and no cache file", async () => {
    const result = await run(["--live"], {
      createClients: async () => {
        throw new Error("no socket");
      },
    });
    expect(result.code).toBe(SPEECH_EXIT_LIVE_FAILED);
    expect(result.stderr).toContain("Live run stopped: no socket");
    expect(existsSync(cacheFile)).toBe(false);
  });

  it("an abort stops the live run with exit code 3", async () => {
    const controller = new AbortController();
    controller.abort();
    const clients = new FakeClients();
    const stderr: string[] = [];
    const code = await runSpeechCommand(
      ["--live", "--pace=0"],
      { stdout: () => {}, stderr: (text) => stderr.push(text) },
      {
        env: {},
        writeFile: async () => {
          throw new Error("The command must not write a report.");
        },
        signal: controller.signal,
        now: () => NOW,
        target: TARGET,
        setFile: small.file,
        rootDir: small.root,
        cacheDir,
        reportPath,
        createClients: clients.create,
      },
    );
    expect(code).toBe(SPEECH_EXIT_LIVE_FAILED);
    expect(stderr.join("\n")).toContain("Live run stopped:");
    expect(clients.sttTurns).toBe(0);
    expect(clients.closes).toBe(1);
    expect(existsSync(cacheFile)).toBe(false);
  });

  it("--limit stops the live run after n new transcripts", async () => {
    const clients = new FakeClients();
    const first = await run(["--live", "--pace=0", "--limit=2"], { createClients: clients.create });
    expect(first.code).toBe(SPEECH_EXIT_NO_TRANSCRIPT);
    expect(await cacheEntryCount()).toBe(2);
    expect(clients.sttTurns).toBe(2);
    expect(clients.ttsTurns).toBe(0);
    expect(clients.closes).toBe(1);
    expect(first.stderrLines).toContain("Not in the cache: 5 of 7 transcripts.");

    // The next run starts after the cached entries: the fake STT gives the next texts of the sequence.
    const rest = new FakeClients(TEXTS.slice(2).map((text) => ({ text })));
    const second = await run(["--live", "--pace=0"], { createClients: rest.create });
    expect(second.code).toBe(SPEECH_EXIT_OK);
    expect(second.stdoutLines).toContain("- Transcriptions: 5 (4 clips, 1 round-trip rows). In the cache: 2 of 7.");
    expect(rest.sttTurns).toBe(5);
    expect(await cacheEntryCount()).toBe(7);
    expect(second.stdoutLines).toContain(WHITE_ROW);
    expect(second.stdoutLines).toContain(ROUND_TRIP_ROW);
  });

  it("an absent entry gives exit code 4 and no score for its condition", async () => {
    await recordFull();
    const cache = await readTranscriptCache(cacheFile);
    if (cache === null) {
      throw new Error("The record made no cache file.");
    }
    await writeTranscriptCache(cacheFile, {
      ...cache,
      entries: cache.entries.filter((entry) => !(entry.conditionId === "white-10db" && entry.itemId === "human-1")),
    });

    const result = await run([], { env: unreadableEnv });
    expect(result.code).toBe(SPEECH_EXIT_NO_TRANSCRIPT);
    expect(result.stderrLines).toEqual(["Not in the cache: 1 of 7 transcripts.", "- white-10db / human-1 (absent)"]);
    expect(result.stdoutLines).toContain(
      "| white-10db | 2 of 3 | not complete | not complete | not complete | not complete | not complete | not complete | not complete |",
    );
    expect(result.stdoutLines).toContain(CLEAN_ROW);
    expect(result.stdoutLines).toContain(ROUND_TRIP_ROW);
    expect(result.stdoutLines).not.toContain(WHITE_ROW);
    expect(result.stdout).toContain("Transcripts in the cache: 6 of 7.");
  });

  it("an out-of-date entry gives exit code 4", async () => {
    await recordFull();
    const padded = await makeTempSpeechSet((set) => {
      set.padMs = 300;
    });
    others.push(padded);
    const result = await run([], { set: padded });
    expect(result.code).toBe(SPEECH_EXIT_NO_TRANSCRIPT);
    // The pads change the audio of each clip, so the 6 clip entries are out of date. The round-trip key has no audio.
    expect(result.stderrLines).toContain("Not in the cache: 6 of 7 transcripts.");
    expect(result.stderrLines.filter((line) => line.endsWith("(out_of_date)")).length).toBe(6);
    expect(result.stderrLines).toContain("- clean / bench-01 (out_of_date)");
    expect(result.stdoutLines).toContain(ROUND_TRIP_ROW);
    expect(result.stdoutLines).not.toContain(CLEAN_ROW);
  });

  it("a cache file that is not valid gives exit code 5", async () => {
    await recordFull();
    for (const text of ["{}\n", "not json", "[1, 2, 3]\n"]) {
      await writeFile(cacheFile, text, "utf8");
      const result = await run([]);
      expect({ text, code: result.code }).toEqual({ text, code: SPEECH_EXIT_INVALID_CACHE });
      expect(result.stderr).toContain(cacheFile);
      expect(result.stdout).toBe("");
    }
    // --plan and --live also stop before a client.
    expect((await run(["--plan"])).code).toBe(SPEECH_EXIT_INVALID_CACHE);
    const clients = new FakeClients();
    expect((await run(["--live"], { createClients: clients.create })).code).toBe(SPEECH_EXIT_INVALID_CACHE);
    expect(clients.creates).toBe(0);
  });

  it("a speech set that is not valid gives exit code 1", async () => {
    const bad = await makeTempSpeechSet((set) => {
      set.padMs = -1;
    });
    others.push(bad);
    for (const argv of [[], ["--plan"], ["--write"], ["--live"]]) {
      const clients = new FakeClients();
      const result = await run(argv, { set: bad, createClients: clients.create });
      expect({ argv, code: result.code }).toEqual({ argv, code: SPEECH_EXIT_INVALID_SET });
      expect(result.stderr).toContain("Speech set problems");
      expect(result.stdout).toBe("");
      expect(result.writes).toEqual([]);
      expect(clients.creates).toBe(0);
    }
  });

  it("a command line that is not correct gives exit code 2", async () => {
    expect(SPEECH_USAGE.startsWith("Usage: pnpm eval:speech [options]")).toBe(true);
    for (const option of ["--live", "--plan", "--write", "--pace=<n>", "--limit=<n>", "--help"]) {
      expect(SPEECH_USAGE).toContain(option);
    }
    for (const code of ["0", "1", "2", "3", "4", "5"]) {
      expect(SPEECH_USAGE.split("\n").some((line) => line.trimStart().startsWith(`${code} `))).toBe(true);
    }

    const bad = [
      ["--bogus"],
      ["extra"],
      ["--plan", "--live"],
      ["--plan", "--write"],
      ["--plan", "--help"],
      ["--pace=0"],
      ["--limit=2"],
      ["--write", "--pace=1"],
      ["--live", "--pace=-1"],
      ["--live", "--pace=x"],
      ["--live", "--pace="],
      ["--live", "--pace=Infinity"],
      ["--live", "--limit=0"],
      ["--live", "--limit=1.5"],
      ["--live", "--limit="],
      ["--live", "--pace"],
    ];
    for (const argv of bad) {
      const clients = new FakeClients();
      const result = await run(argv, { env: unreadableEnv, createClients: clients.create });
      expect({ argv, code: result.code }).toEqual({ argv, code: SPEECH_EXIT_USAGE });
      expect(result.stderr).toContain(SPEECH_USAGE);
      expect(result.stdout).toBe("");
      expect(clients.creates).toBe(0);
    }

    const help = await run(["--help"], { env: unreadableEnv });
    expect(help.code).toBe(SPEECH_EXIT_OK);
    expect(help.stdout).toBe(SPEECH_USAGE);
    const dashDash = await run(["--", "--plan"], { env: unreadableEnv });
    expect(dashDash.code).toBe(SPEECH_EXIT_OK);
    expect(dashDash.stdoutLines).toContain(PLAN_LINE);
  });

  it(
    "the committed report is the report of the committed cache",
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
          createClients: throwingClients,
        },
      );
      const committed = (await readFile(COMMITTED_REPORT, "utf8")).replace(/\r\n/g, "\n");
      expect(`${stdout.join("\n")}\n`).toBe(committed);
      expect(writes).toEqual([]);
    },
    120_000,
  );
});
