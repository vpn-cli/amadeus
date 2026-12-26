import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { VadAdapter } from "@amadeus/server/src/adapters/types.js";
import { detectorScoreProblems, DetectorScoresError, parseDetectorScores, type DetectorScores } from "./detector-scores.js";
import { DEFAULT_TURN_TAKING_MANIFEST, loadTurnTakingSet, REPO_ROOT, TurnTakingSetError } from "./manifest.js";
import { sweepTurnPolicy, textRulePoints } from "./policy-sweep.js";
import { computeWindowProbabilities, WavFormatError } from "./probabilities.js";
import { renderTurnTakingReport } from "./report.js";
import { clipSummary, sweepBargeIn, sweepEndOfTurn, type ClipInput } from "./sweep.js";

export const TURN_TAKING_EXIT_OK = 0;
/** The manifest, a label file or a WAV file is not valid. */
export const TURN_TAKING_EXIT_INVALID_SET = 1;
/** The command line is not correct. */
export const TURN_TAKING_EXIT_USAGE = 2;
/** The scores file cannot be read, is not valid, or does not match the set. */
export const TURN_TAKING_EXIT_INVALID_SCORES = 3;

/** The option that reads the scores of an external detector from a file. */
const DETECTOR_SCORES_OPTION = "--detector-scores";

/** The command that writes the committed report. The report prints it. */
export const TURN_TAKING_WRITE_COMMAND = "pnpm eval:turn-taking --write";

/** The committed report. */
export const DEFAULT_TURN_TAKING_REPORT = path.join(REPO_ROOT, "docs", "turn-taking-report.md");

export const TURN_TAKING_USAGE = [
  "Usage: pnpm eval:turn-taking [options]",
  "",
  "Runs Silero VAD on each clip of packages/evals/turn-taking/clips.json, sweeps the end-of-turn",
  "and barge-in thresholds, and prints the report as Markdown.",
  "",
  "Options:",
  "  --write   Write the report to docs/turn-taking-report.md and print one summary line.",
  "  --detector-scores <file>   Add the detector of a scores file (JSON, path from the repo root) to the policy sweep. Not with --write.",
  "  --help    Print this text.",
].join("\n");

export interface TurnTakingIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export interface TurnTakingDeps {
  /** The VAD that gives the window probabilities. The bin gives `SileroVadAdapter`. */
  readonly vad: VadAdapter;
  /** The model file of the VAD. The report shows its path and the first 16 hex characters of its SHA-256. */
  readonly modelPath: string;
  readonly writeFile: (file: string, text: string) => Promise<void>;
  readonly manifestPath?: string;
  readonly repoRoot?: string;
  readonly reportPath?: string;
  readonly readFile?: (file: string) => Promise<Uint8Array>;
}

interface ParsedArgs {
  readonly write: boolean;
  readonly help: boolean;
  /** The value of `--detector-scores`, or `null` if the option is not given. */
  readonly detectorScores: string | null;
  readonly problem: string | null;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  let write = false;
  let help = false;
  let detectorScores: string | null = null;
  let detectorScoresCount = 0;
  let problem: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--") {
      continue;
    }
    if (arg === DETECTOR_SCORES_OPTION || arg.startsWith(`${DETECTOR_SCORES_OPTION}=`)) {
      let value: string | undefined;
      if (arg === DETECTOR_SCORES_OPTION) {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          value = next;
          i += 1;
        }
      } else {
        value = arg.slice(DETECTOR_SCORES_OPTION.length + 1);
      }
      detectorScoresCount += 1;
      if (detectorScoresCount > 1) {
        problem ??= `Option "${DETECTOR_SCORES_OPTION}" is given two times.`;
      } else if (value === undefined || value === "") {
        problem ??= `Option "${DETECTOR_SCORES_OPTION}" needs a file path.`;
      } else {
        detectorScores = value;
      }
    } else if (arg === "--write") {
      write = true;
    } else if (arg === "--help") {
      help = true;
    } else if (arg.startsWith("--")) {
      problem ??= `Unknown option "${arg}".`;
    } else {
      problem ??= `Unexpected argument "${arg}".`;
    }
  }
  if (write && detectorScoresCount > 0) {
    problem ??= `Do not use "--write" with "${DETECTOR_SCORES_OPTION}".`;
  }
  return { write, help, detectorScores, problem };
}

function displayPath(file: string, repoRoot: string): string {
  const relative = path.relative(repoRoot, file);
  return relative.startsWith("..") || path.isAbsolute(relative) ? file : relative.split(path.sep).join("/");
}

async function readBytes(file: string): Promise<Uint8Array> {
  return new Uint8Array(await readFile(file));
}

/**
 * Reads the scores file and compares it with the points of the set. Throws `DetectorScoresError`:
 * each problem starts with the shown path of the file.
 */
async function loadDetectorScores(
  file: string,
  shown: string,
  read: (file: string) => Promise<Uint8Array>,
  clips: readonly ClipInput[],
): Promise<DetectorScores> {
  const withPath = (problems: readonly string[]): DetectorScoresError =>
    new DetectorScoresError(problems.map((problem) => `${shown}: ${problem}`));
  let text: string;
  try {
    text = new TextDecoder("utf-8").decode(await read(file));
  } catch (err) {
    throw withPath([`cannot read the file (${err instanceof Error ? err.message : String(err)})`]);
  }
  let scores: DetectorScores;
  try {
    scores = parseDetectorScores(text);
  } catch (err) {
    if (err instanceof DetectorScoresError) {
      throw withPath(err.problems);
    }
    throw err;
  }
  const problems = detectorScoreProblems(scores, textRulePoints(clips));
  if (problems.length > 0) {
    throw withPath(problems);
  }
  return scores;
}

/** Runs the turn-taking sweep and returns the exit code. */
export async function runTurnTakingCommand(
  argv: readonly string[],
  io: TurnTakingIo,
  deps: TurnTakingDeps,
): Promise<number> {
  const args = parseArgs(argv);
  if (args.help) {
    io.stdout(TURN_TAKING_USAGE);
    return TURN_TAKING_EXIT_OK;
  }
  if (args.problem !== null) {
    io.stderr(`${args.problem}\n\n${TURN_TAKING_USAGE}`);
    return TURN_TAKING_EXIT_USAGE;
  }

  const repoRoot = deps.repoRoot ?? REPO_ROOT;
  const read = deps.readFile ?? readBytes;

  let set: Awaited<ReturnType<typeof loadTurnTakingSet>>;
  try {
    set = await loadTurnTakingSet(deps.manifestPath ?? DEFAULT_TURN_TAKING_MANIFEST, repoRoot);
  } catch (err) {
    if (err instanceof TurnTakingSetError) {
      io.stderr(err.message);
      return TURN_TAKING_EXIT_INVALID_SET;
    }
    throw err;
  }

  const clips: ClipInput[] = [];
  const problems: string[] = [];
  for (const entry of set) {
    try {
      const { probabilities, durationMs } = await computeWindowProbabilities(await read(entry.wavPath), deps.vad);
      clips.push({ id: entry.id, background: entry.background, durationMs, truth: entry.truth, probabilities });
    } catch (err) {
      if (!(err instanceof WavFormatError)) {
        throw err;
      }
      problems.push(`${entry.id}: ${entry.wav}: ${err.message}`);
    }
  }
  if (problems.length > 0) {
    io.stderr(new TurnTakingSetError(problems).message);
    return TURN_TAKING_EXIT_INVALID_SET;
  }

  let detector: { readonly file: string; readonly scores: DetectorScores } | null = null;
  if (args.detectorScores !== null) {
    const file = path.resolve(repoRoot, args.detectorScores);
    const shown = displayPath(file, repoRoot);
    try {
      detector = { file: shown, scores: await loadDetectorScores(file, shown, read, clips) };
    } catch (err) {
      if (err instanceof DetectorScoresError) {
        io.stderr(err.message);
        return TURN_TAKING_EXIT_INVALID_SCORES;
      }
      throw err;
    }
  }

  const report = renderTurnTakingReport({
    command: TURN_TAKING_WRITE_COMMAND,
    modelFile: displayPath(deps.modelPath, repoRoot),
    modelSha256Prefix: createHash("sha256").update(await read(deps.modelPath)).digest("hex").slice(0, 16),
    clips: clips.map(clipSummary),
    endOfTurn: sweepEndOfTurn(clips),
    bargeIn: sweepBargeIn(clips),
    turnPolicy: sweepTurnPolicy(clips, undefined, detector?.scores ?? null),
    textRulePoints: textRulePoints(clips),
    ...(detector === null ? {} : { detectorScores: detector }),
  });

  if (!args.write) {
    io.stdout(report.replace(/\n$/, ""));
    return TURN_TAKING_EXIT_OK;
  }

  const reportPath = deps.reportPath ?? DEFAULT_TURN_TAKING_REPORT;
  await deps.writeFile(reportPath, report);
  const count = (pick: (clip: ClipInput) => number): number => clips.reduce((sum, clip) => sum + pick(clip), 0);
  io.stdout(
    [
      `Wrote ${displayPath(reportPath, repoRoot)}.`,
      `Clips: ${clips.length}.`,
      `Turns: ${count((clip) => clip.truth.turns.length)}.`,
      `Labeled pauses: ${count((clip) => clip.truth.pauses.length)}.`,
      `Acks: ${count((clip) => clip.truth.acks.length)}.`,
      `Events: ${count((clip) => clip.truth.events.length)}.`,
    ].join(" "),
  );
  return TURN_TAKING_EXIT_OK;
}
