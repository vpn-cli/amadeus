import path from "node:path";
import {
  createLiveSpeechClients,
  SPEECH_LIVE_TARGET,
  SpeechLiveConfigError,
  type SpeechLiveClients,
} from "./providers.js";
import { SPEECH_ROUND_TRIP_CONDITION_ID } from "./score.js";
import { renderSpeechReport } from "./speech-report.js";
import {
  buildSpeechItems,
  formatSpeechPlan,
  planSpeechRun,
  recordSpeechRun,
  replaySpeechRun,
  type SpeechItem,
  type SpeechMiss,
  type SpeechRunTarget,
  summarizeSpeechReplay,
} from "./speech-run.js";
import {
  DEFAULT_SPEECH_ROOT_DIR,
  DEFAULT_SPEECH_SET_FILE,
  type LoadedSpeechSet,
  loadSpeechSet,
  SpeechSetLoadError,
} from "./speech-set-loader.js";
import {
  DEFAULT_TRANSCRIPT_CACHE_DIR,
  emptyTranscriptCache,
  findTranscript,
  readTranscriptCache,
  type TranscriptCache,
  TranscriptCacheError,
  transcriptCacheFile,
  writeTranscriptCache,
} from "./transcript-cache.js";

export const SPEECH_EXIT_OK = 0;
/** The speech set, a clip file or a label is not valid. */
export const SPEECH_EXIT_INVALID_SET = 1;
/** The command line is not correct. */
export const SPEECH_EXIT_USAGE = 2;
/** The live run cannot start, or a provider call failed. */
export const SPEECH_EXIT_LIVE_FAILED = 3;
/** The cache does not have a usable transcript for one or more items. */
export const SPEECH_EXIT_NO_TRANSCRIPT = 4;
/** The cache file is not valid. */
export const SPEECH_EXIT_INVALID_CACHE = 5;

/** The command that writes the committed report. The report prints it. */
export const SPEECH_WRITE_COMMAND = "pnpm eval:speech --write";

/** <repo root>/docs/speech-report.md */
export const DEFAULT_SPEECH_REPORT: string = path.join(DEFAULT_SPEECH_ROOT_DIR, "docs", "speech-report.md");

/** The count of misses that the command lists one by one. */
const MAX_LISTED_MISSES = 10;

export const SPEECH_USAGE = [
  "Usage: pnpm eval:speech [options]",
  "",
  "Gets the transcript of each clip and condition of packages/evals/speech/speech-set.json from the",
  "transcript cache, scores it, and prints the speech report as Markdown. The default mode reads no",
  "API key and makes no provider call.",
  "",
  "Options:",
  "  --plan        Print the plan of a live run (transcriptions, minutes of audio, TTS characters) and stop.",
  "  --live        Print the plan, then get each transcript that is not in the cache from the providers",
  "                and add it to the cache. Needs DEEPGRAM_API_KEY. Then make the report.",
  "  --write       Write the report to docs/speech-report.md and print one line.",
  "  --pace=<n>    With --live: the pace of the audio to the STT. 1 is real time, 0 is no wait. Default: 1.",
  "  --limit=<n>   With --live: stop after n new transcripts (an integer of 1 or more).",
  "  --help        Print this text.",
  "",
  "Exit codes:",
  "  0  The report has all transcripts.",
  "  1  The speech set is not valid.",
  "  2  The command line is not correct.",
  "  3  The live run cannot start, or a provider call failed.",
  "  4  One or more transcripts are not in the cache, or the cache entry is out of date.",
  "  5  The cache file is not valid.",
].join("\n");

export interface SpeechCommandIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export interface SpeechCommandDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Writes the report file. */
  readonly writeFile: (file: string, text: string) => Promise<void>;
  readonly signal?: AbortSignal;
  /** The wall time as ISO text, for `recordedAt`. */
  readonly now?: () => string;
  readonly target?: SpeechRunTarget;
  readonly createClients?: (
    env: Readonly<Record<string, string | undefined>>,
    options: { readonly pace: number },
  ) => Promise<SpeechLiveClients>;
  readonly setFile?: string;
  readonly rootDir?: string;
  readonly cacheDir?: string;
  readonly reportPath?: string;
}

interface ParsedArgs {
  readonly live: boolean;
  readonly plan: boolean;
  readonly write: boolean;
  readonly help: boolean;
  readonly pace: number;
  readonly limit: number | undefined;
}

type ParseResult = { readonly ok: true; readonly args: ParsedArgs } | { readonly ok: false; readonly problem: string };

const PACE_FORMAT = /^\d+(?:\.\d+)?$/;
const LIMIT_FORMAT = /^\d+$/;

function parseArgs(argv: readonly string[]): ParseResult {
  let live = false;
  let plan = false;
  let write = false;
  let help = false;
  let paceText: string | undefined;
  let limitText: string | undefined;
  for (const arg of argv) {
    if (arg === "--") {
      continue;
    }
    if (arg === "--live") {
      live = true;
    } else if (arg === "--plan") {
      plan = true;
    } else if (arg === "--write") {
      write = true;
    } else if (arg === "--help") {
      help = true;
    } else if (arg.startsWith("--pace=")) {
      paceText = arg.slice("--pace=".length);
    } else if (arg.startsWith("--limit=")) {
      limitText = arg.slice("--limit=".length);
    } else if (arg.startsWith("--")) {
      return { ok: false, problem: `Unknown option "${arg}".` };
    } else {
      return { ok: false, problem: `Unexpected argument "${arg}".` };
    }
  }

  if (plan && (live || write || help || paceText !== undefined || limitText !== undefined)) {
    return { ok: false, problem: "The option --plan cannot be used with a different option." };
  }
  if (!live && paceText !== undefined) {
    return { ok: false, problem: "The option --pace needs --live." };
  }
  if (!live && limitText !== undefined) {
    return { ok: false, problem: "The option --limit needs --live." };
  }

  let pace = 1;
  if (paceText !== undefined) {
    const value = Number(paceText);
    if (!PACE_FORMAT.test(paceText) || !Number.isFinite(value) || value < 0) {
      return { ok: false, problem: `The value of --pace must be a finite number of 0 or more, not "${paceText}".` };
    }
    pace = value;
  }

  let limit: number | undefined;
  if (limitText !== undefined) {
    const value = Number(limitText);
    if (!LIMIT_FORMAT.test(limitText) || !Number.isSafeInteger(value) || value < 1) {
      return { ok: false, problem: `The value of --limit must be an integer of 1 or more, not "${limitText}".` };
    }
    limit = value;
  }

  return { ok: true, args: { live, plan, write, help, pace, limit } };
}

/** The path from `rootDir` with '/', or the full path if the file is not below `rootDir`. */
function displayPath(file: string, rootDir: string): string {
  const relative = path.relative(rootDir, file);
  return relative === "" || relative.startsWith("..") || path.isAbsolute(relative)
    ? file
    : relative.split(path.sep).join("/");
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function missLines(misses: readonly SpeechMiss[], total: number): string {
  const lines = [`Not in the cache: ${misses.length} of ${total} transcripts.`];
  for (const miss of misses.slice(0, MAX_LISTED_MISSES)) {
    lines.push(`- ${miss.conditionId} / ${miss.itemId} (${miss.reason})`);
  }
  if (misses.length > MAX_LISTED_MISSES) {
    lines.push(`- and ${misses.length - MAX_LISTED_MISSES} more`);
  }
  return lines.join("\n");
}

function transcriptOf(cache: TranscriptCache, item: SpeechItem): string {
  const lookup = findTranscript(cache, item.request);
  return lookup.status === "hit" ? lookup.entry.transcript : "";
}

/**
 * Runs the speech set and returns the exit code. The default mode reads the cache only. The live mode
 * starts only with `--live`: it prints the plan, then adds each new transcript to the cache file.
 */
export async function runSpeechCommand(
  argv: readonly string[],
  io: SpeechCommandIo,
  deps: SpeechCommandDeps,
): Promise<number> {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    io.stderr(`${parsed.problem}\n\n${SPEECH_USAGE}`);
    return SPEECH_EXIT_USAGE;
  }
  const { args } = parsed;
  if (args.help) {
    io.stdout(SPEECH_USAGE);
    return SPEECH_EXIT_OK;
  }

  const target = deps.target ?? SPEECH_LIVE_TARGET;
  const rootDir = deps.rootDir ?? DEFAULT_SPEECH_ROOT_DIR;
  const signal = deps.signal ?? new AbortController().signal;
  const now = deps.now ?? (() => new Date().toISOString());

  let loaded: LoadedSpeechSet;
  try {
    loaded = await loadSpeechSet(deps.setFile ?? DEFAULT_SPEECH_SET_FILE, rootDir);
  } catch (err) {
    if (err instanceof SpeechSetLoadError) {
      io.stderr(err.message);
      return SPEECH_EXIT_INVALID_SET;
    }
    throw err;
  }

  const items = await buildSpeechItems(loaded, target);
  const cacheFile = transcriptCacheFile(target.stt.provider, target.stt.model, deps.cacheDir ?? DEFAULT_TRANSCRIPT_CACHE_DIR);
  let cache: TranscriptCache | null;
  try {
    cache = await readTranscriptCache(cacheFile);
  } catch (err) {
    if (err instanceof TranscriptCacheError) {
      io.stderr(err.message);
      return SPEECH_EXIT_INVALID_CACHE;
    }
    throw err;
  }

  const plan = planSpeechRun(items, cache);
  const planText = formatSpeechPlan(plan, target);
  if (args.plan) {
    io.stdout(planText);
    return SPEECH_EXIT_OK;
  }

  if (args.live) {
    io.stdout(planText);
    if (plan.transcriptions > 0) {
      const createClients = deps.createClients ?? createLiveSpeechClients;
      let clients: SpeechLiveClients;
      try {
        clients = await createClients(deps.env, { pace: args.pace });
      } catch (err) {
        io.stderr(err instanceof SpeechLiveConfigError ? err.message : `Live run stopped: ${errorMessage(err)}`);
        return SPEECH_EXIT_LIVE_FAILED;
      }
      try {
        const result = await recordSpeechRun({
          items,
          cache: cache ?? emptyTranscriptCache(target.stt.provider, target.stt.model),
          transcriber: clients.transcriber,
          synthesizer: clients.synthesizer,
          signal,
          now,
          ...(args.limit === undefined ? {} : { limit: args.limit }),
          onEntry: async (next, item) => {
            await writeTranscriptCache(cacheFile, next);
            io.stdout(`New transcript: ${item.conditionId} / ${item.itemId}: ${JSON.stringify(transcriptOf(next, item))}`);
          },
        });
        cache = result.cache;
      } catch (err) {
        io.stderr(`Live run stopped: ${errorMessage(err)}`);
        return SPEECH_EXIT_LIVE_FAILED;
      } finally {
        await clients.close();
      }
    }
  }

  const replay = replaySpeechRun(items, cache);
  const results = summarizeSpeechReplay(items, replay);
  const report = renderSpeechReport({
    command: SPEECH_WRITE_COMMAND,
    stt: target.stt,
    tts: target.tts,
    cacheFile: displayPath(cacheFile, rootDir),
    padMs: loaded.set.padMs,
    clips: loaded.set.clips.length,
    conditions: results.filter((result) => result.id !== SPEECH_ROUND_TRIP_CONDITION_ID),
    roundTrip: results.find((result) => result.id === SPEECH_ROUND_TRIP_CONDITION_ID) ?? null,
  });

  if (args.write) {
    const reportPath = deps.reportPath ?? DEFAULT_SPEECH_REPORT;
    await deps.writeFile(reportPath, report);
    io.stdout(`Wrote ${displayPath(reportPath, rootDir)}.`);
  } else {
    io.stdout(report.replace(/\n$/, ""));
  }

  if (replay.misses.length > 0) {
    io.stderr(missLines(replay.misses, items.length));
    return SPEECH_EXIT_NO_TRANSCRIPT;
  }
  return SPEECH_EXIT_OK;
}
