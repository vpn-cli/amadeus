import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import { DEFAULT_LIVE_KEY_ENV, withoutKey } from "../cli-shared.js";
import { JUDGE_TEMPERATURE } from "../judge/config.js";
import { judgeTurn } from "../judge/judge-turn.js";
import type { JudgeInput } from "../judge/prompt.js";
import { parseEvalLlmProvider } from "../llm-provider.js";
import { loadScenarios } from "../loader.js";
import {
  pacedAdapter,
  RECORD_MIN_REQUEST_INTERVAL_MS,
  RECORD_RATE_LIMIT_MAX_RETRIES,
  realRecordSleep,
  RequestPacer,
} from "../record/request-pacing.js";
import { EVAL_SETS } from "../sets.js";
import {
  DEFAULT_SPLIT_SEED,
  DROP_CAUSES,
  type DropCause,
  evalTextHashes,
  type RecordFile,
  selectDialogs,
  splitByPersona,
  toJsonl,
} from "./build.js";
import { datasetCard } from "./card.js";
import { createRoleAdapter, DEFAULT_DATA_DIR } from "./cli-generate.js";
import { FINETUNE_EXIT_FAILED, FINETUNE_EXIT_OK, type FinetuneIo, FinetuneUsageError, wholeNumber } from "./io.js";
import { loadTrainingPersonas } from "./personas.js";
import { validateDataset } from "./validate.js";

async function readRecordFiles(dir: string): Promise<readonly RecordFile[]> {
  let entries: string[];
  try {
    entries = await readdir(dir, { recursive: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new FinetuneUsageError(`The record folder ${dir} does not exist. Run finetune generate first.`);
    }
    throw err;
  }
  const names = entries
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.split(path.sep).join("/"))
    .sort();
  const files: RecordFile[] = [];
  for (const file of names) {
    const text = await readFile(path.join(dir, file), "utf8");
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      value = undefined;
    }
    files.push({ file, value });
  }
  return files;
}

/** The judge reads the tool results, and drops a dialog that has a reply with a fact that is not in them. */
function judgeFunction(adapter: LlmAdapter): (input: JudgeInput) => Promise<string | null> {
  return async (input) => {
    const outcome = await judgeTurn(adapter, input);
    if (outcome.kind === "bad_output") {
      return `No verdict: ${outcome.problem}`;
    }
    return outcome.verdict === "faithful" ? null : outcome.reason;
  };
}

function teacherModels(files: readonly RecordFile[]): ReadonlySet<string> {
  return new Set(
    files.flatMap(({ value }) => {
      const source = (value as { source?: { teacherModel?: unknown } } | null | undefined)?.source;
      return typeof source === "object" && typeof source.teacherModel === "string" ? [source.teacherModel] : [];
    }),
  );
}

/** `finetune build`: records to `train.jsonl`, `validation.jsonl` and `dataset-card.md`. */
export async function runBuild(argv: readonly string[], io: FinetuneIo): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    strict: true,
    options: {
      in: { type: "string" },
      out: { type: "string" },
      personas: { type: "string" },
      seed: { type: "string" },
      judge: { type: "boolean", default: false },
      "judge-provider": { type: "string", default: "local" },
      "judge-model": { type: "string" },
      "key-env": { type: "string", default: DEFAULT_LIVE_KEY_ENV },
      "interval-ms": { type: "string" },
    },
  });
  const inDir = values.in === undefined ? path.join(DEFAULT_DATA_DIR, "records") : path.resolve(io.cwd, values.in);
  const outDir = values.out === undefined ? path.join(DEFAULT_DATA_DIR, "dataset") : path.resolve(io.cwd, values.out);
  const seed = wholeNumber("seed", values.seed, DEFAULT_SPLIT_SEED, 0);
  const minRequestIntervalMs = wholeNumber("interval-ms", values["interval-ms"], RECORD_MIN_REQUEST_INTERVAL_MS, 0);
  const files = await readRecordFiles(inDir);
  const personas = await loadTrainingPersonas(
    values.personas === undefined ? undefined : path.resolve(io.cwd, values.personas),
  );

  let judge: ((input: JudgeInput) => Promise<string | null>) | undefined;
  let judgeName: string | null = null;
  let clean = (text: string): string => text;
  if (values.judge) {
    const provider = parseEvalLlmProvider(values["judge-provider"]);
    const model = values["judge-model"]?.trim() ?? "";
    if (provider === null || model === "") {
      throw new FinetuneUsageError("--judge needs --judge-model and a --judge-provider of groq or local.");
    }
    if (teacherModels(files).has(model)) {
      throw new FinetuneUsageError(`The judge model ${model} is a teacher of these records. Use a different model.`);
    }
    const { adapter, secrets } = await createRoleAdapter(io, { provider, model }, JUDGE_TEMPERATURE, values["key-env"]);
    clean = (text) => secrets.reduce((result, secret) => withoutKey(result, secret), text);
    judge = judgeFunction(
      provider === "local"
        ? adapter
        : pacedAdapter(adapter, {
            pacer: new RequestPacer({
              now: io.clock ?? (() => performance.now()),
              sleep: io.sleep ?? realRecordSleep,
              minRequestIntervalMs,
            }),
            maxRateLimitRetries: RECORD_RATE_LIMIT_MAX_RETRIES,
            onRequest: () => {},
          }),
    );
    judgeName = `${provider} ${model}`;
  }

  const scenarios = (await Promise.all(EVAL_SETS.map((set) => loadScenarios(set.scenariosDir)))).flat();
  let selection: Awaited<ReturnType<typeof selectDialogs>>;
  try {
    selection = await selectDialogs({
      files,
      personas,
      evalHashes: evalTextHashes(scenarios.map(({ scenario }) => scenario)),
      judge,
    });
  } catch (err) {
    io.stderr(clean(`The build stopped and wrote no file: ${err instanceof Error ? err.message : String(err)}`));
    return FINETUNE_EXIT_FAILED;
  }

  for (const { file, reason } of selection.dropped) {
    io.stdout(clean(`dropped ${file}: ${reason.replace(/\s+/g, " ")}`));
  }
  io.stdout(`Dialogs: ${selection.kept.length} kept, ${selection.dropped.length} dropped`);
  for (const cause of Object.keys(DROP_CAUSES) as DropCause[]) {
    const count = selection.dropped.filter((dialog) => dialog.cause === cause).length;
    if (count > 0) {
      io.stdout(`  ${count}: ${DROP_CAUSES[cause]}`);
    }
  }

  const split = splitByPersona(selection.kept, seed);
  if (split.train.length === 0 || split.validation.length === 0) {
    io.stderr("The dataset needs good dialogs of 2 or more personas. No file was written.");
    return FINETUNE_EXIT_FAILED;
  }
  const parts = [
    { name: "train.jsonl", text: toJsonl(split.train) },
    { name: "validation.jsonl", text: toJsonl(split.validation) },
  ];
  for (const { name, text } of parts) {
    const checked = validateDataset(text);
    if (!checked.ok) {
      io.stderr(`${name}:${checked.line}: ${checked.problem}. No file was written.`);
      return FINETUNE_EXIT_FAILED;
    }
  }
  await mkdir(outDir, { recursive: true });
  for (const { name, text } of parts) {
    await writeFile(path.join(outDir, name), text, "utf8");
  }
  await writeFile(path.join(outDir, "dataset-card.md"), clean(datasetCard({ selection, split, seed, judge: judgeName })), "utf8");
  io.stdout(`Wrote ${split.train.length} train rows and ${split.validation.length} validation rows to ${outDir}`);
  return FINETUNE_EXIT_OK;
}
