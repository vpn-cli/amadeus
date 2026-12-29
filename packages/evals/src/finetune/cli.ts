import { runBuild } from "./cli-build.js";
import { runLocalEvalCommand } from "./cli-eval.js";
import { runGenerate } from "./cli-generate.js";
import { runValidate } from "./cli-validate.js";
import { FINETUNE_EXIT_FAILED, FINETUNE_EXIT_USAGE, type FinetuneIo, FinetuneUsageError } from "./io.js";

export const FINETUNE_USAGE = [
  "Usage: pnpm -C packages/evals finetune <command> [options]",
  "",
  "generate   Runs the simulated caller against a teacher model and writes one record for each dialog.",
  "           Without --live it prints the plan only. Options: --live --teacher-provider --teacher-model",
  "           --teacher-licence --caller-provider --caller-model --caller-licence --samples --limit",
  "           --interval-ms --out --personas --key-env",
  "build      Makes train.jsonl, validation.jsonl and dataset-card.md from the records that pass the graders.",
  "           Options: --in --out --personas --seed --judge --judge-provider --judge-model --key-env --interval-ms",
  "validate   Checks each line of a dataset file: finetune validate <file>. Exit code 1 for a fault.",
  "eval       Runs the tool-call cases on the local server of LOCAL_LLM_BASE_URL, with the full prompt and with",
  "           the student prompt. Options: --model --set --cold-runs",
].join("\n");

const COMMANDS: Readonly<Record<string, (argv: readonly string[], io: FinetuneIo) => Promise<number>>> = {
  generate: runGenerate,
  build: runBuild,
  validate: runValidate,
  eval: runLocalEvalCommand,
};

function isArgumentError(err: unknown): err is Error {
  return err instanceof Error && String((err as NodeJS.ErrnoException).code).startsWith("ERR_PARSE_ARGS");
}

/** Runs one `finetune` command and gives the exit code. */
export async function runFinetuneCli(argv: readonly string[], io: FinetuneIo): Promise<number> {
  // pnpm can give a "--" before the arguments.
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  const [name = "", ...rest] = args;
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (command === undefined) {
    const help = name === "" || name === "help" || name === "--help";
    (help ? io.stdout : io.stderr)(help ? FINETUNE_USAGE : `Unknown command "${name}".\n${FINETUNE_USAGE}`);
    return help ? 0 : FINETUNE_EXIT_USAGE;
  }
  try {
    return await command(rest, io);
  } catch (err) {
    if (err instanceof FinetuneUsageError || isArgumentError(err)) {
      io.stderr(err.message);
      return FINETUNE_EXIT_USAGE;
    }
    io.stderr(err instanceof Error ? err.message : String(err));
    return FINETUNE_EXIT_FAILED;
  }
}
