import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { FINETUNE_EXIT_FAILED, FINETUNE_EXIT_OK, type FinetuneIo, FinetuneUsageError } from "./io.js";
import { validateDataset } from "./validate.js";

/** `finetune validate <file>`: exit code 1 and the line number for the first fault. */
export async function runValidate(argv: readonly string[], io: FinetuneIo): Promise<number> {
  const { positionals } = parseArgs({ args: [...argv], strict: true, allowPositionals: true, options: {} });
  const [file, ...more] = positionals;
  if (file === undefined || more.length > 0) {
    throw new FinetuneUsageError("Give one file: finetune validate <file>.");
  }
  const result = validateDataset(await readFile(path.resolve(io.cwd, file), "utf8"));
  if (!result.ok) {
    io.stderr(`${file}:${result.line}: ${result.problem}`);
    return FINETUNE_EXIT_FAILED;
  }
  io.stdout(`${file}: ${result.rows} rows, no fault`);
  return FINETUNE_EXIT_OK;
}
