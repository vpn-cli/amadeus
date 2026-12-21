import path from "node:path";
import { DEFAULT_SCENARIOS_DIR, loadScenarios, ScenarioLoadError, type LoadedScenario } from "./loader.js";

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** The directory that a relative `--dir` value starts from. */
  readonly cwd: string;
}

export const CLI_EXIT_OK = 0;
/** One or more scenario files are not valid. */
export const CLI_EXIT_INVALID_SCENARIOS = 1;
/** The command line is not correct. */
export const CLI_EXIT_USAGE = 2;

export const CLI_USAGE = [
  "Usage: pnpm eval <command> [options]",
  "",
  "Commands:",
  "  list            Validate all scenario files and print one line for each scenario.",
  "",
  "Options:",
  "  --dir=<path>    The scenario directory (default: packages/evals/scenarios).",
  "  --help          Print this text.",
].join("\n");

/** A text table with one line for each scenario, and a line of totals. */
export function formatScenarioList(loaded: readonly LoadedScenario[]): string {
  const rows = [
    ["ID", "TURNS", "CHECKS", "TAGS", "FILE"],
    ...loaded.map(({ file, scenario }) => [
      scenario.id,
      String(scenario.turns.length),
      String(scenario.turns.reduce((sum, turn) => sum + turn.checks.length, 0)),
      scenario.tags.join(","),
      file,
    ]),
  ];
  const widths = rows[0]?.map((_, column) => Math.max(...rows.map((row) => row[column]?.length ?? 0))) ?? [];
  const lines = rows.map((row) =>
    row
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join("  ")
      .trimEnd(),
  );

  const turns = loaded.reduce((sum, { scenario }) => sum + scenario.turns.length, 0);
  const checks = loaded.reduce(
    (sum, { scenario }) => sum + scenario.turns.reduce((inner, turn) => inner + turn.checks.length, 0),
    0,
  );
  return [...lines, "", `Scenarios: ${loaded.length}. Turns: ${turns}. Checks: ${checks}.`].join("\n");
}

interface ParsedArgs {
  readonly command: string | null;
  readonly dir: string | null;
  readonly help: boolean;
  readonly problem: string | null;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  let command: string | null = null;
  let dir: string | null = null;
  let help = false;
  let problem: string | null = null;

  for (const arg of argv) {
    if (arg === "--") {
      continue;
    }
    if (arg === "--help") {
      help = true;
    } else if (arg.startsWith("--dir=")) {
      dir = arg.slice("--dir=".length);
      if (dir === "") {
        problem = "The --dir option needs a path.";
      }
    } else if (arg.startsWith("--")) {
      problem = `Unknown option "${arg}".`;
    } else if (command === null) {
      command = arg;
    } else {
      problem = `Unexpected argument "${arg}".`;
    }
  }
  return { command, dir, help, problem };
}

/** Runs the eval command line and returns the exit code. */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const args = parseArgs(argv);
  if (args.help) {
    io.stdout(CLI_USAGE);
    return CLI_EXIT_OK;
  }
  if (args.problem !== null) {
    io.stderr(`${args.problem}\n\n${CLI_USAGE}`);
    return CLI_EXIT_USAGE;
  }
  if (args.command === null) {
    io.stderr(CLI_USAGE);
    return CLI_EXIT_USAGE;
  }
  if (args.command !== "list") {
    io.stderr(`Unknown command "${args.command}".\n\n${CLI_USAGE}`);
    return CLI_EXIT_USAGE;
  }

  const dir = args.dir === null ? DEFAULT_SCENARIOS_DIR : path.resolve(io.cwd, args.dir);
  try {
    io.stdout(formatScenarioList(await loadScenarios(dir)));
    return CLI_EXIT_OK;
  } catch (err) {
    if (err instanceof ScenarioLoadError) {
      io.stderr(err.message);
      return CLI_EXIT_INVALID_SCENARIOS;
    }
    throw err;
  }
}
