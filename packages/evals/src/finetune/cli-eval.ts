import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { readLocalLlmBaseUrl } from "../llm-provider.js";
import { loadScenarios } from "../loader.js";
import { AGENT_TOOLS_SET, EVAL_SETS, findEvalSet } from "../sets.js";
import { DEFAULT_LOCAL_CALLER_MODEL } from "./cli-generate.js";
import { evalPrompt, formatPromptEval, probeToolCalls } from "./eval.js";
import { FINETUNE_EXIT_FAILED, FINETUNE_EXIT_OK, type FinetuneIo, FinetuneUsageError, wholeNumber } from "./io.js";

/** The request values of a local model in docs/llm-failover.md section 8. */
const EVAL_TEMPERATURE = 0;
const EVAL_MAX_TOKENS = 128;
const DEFAULT_COLD_RUNS = 5;

/** `finetune eval`: sends requests only to the server of `LOCAL_LLM_BASE_URL`. */
export async function runLocalEvalCommand(argv: readonly string[], io: FinetuneIo): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    strict: true,
    options: {
      model: { type: "string", default: DEFAULT_LOCAL_CALLER_MODEL },
      set: { type: "string", default: AGENT_TOOLS_SET.name },
      "cold-runs": { type: "string" },
    },
  });
  const set = findEvalSet(values.set);
  if (set === null) {
    throw new FinetuneUsageError(`--set must be one of these: ${EVAL_SETS.map(({ name }) => name).join(", ")}.`);
  }
  const coldRuns = wholeNumber("cold-runs", values["cold-runs"], DEFAULT_COLD_RUNS, 1);
  const local = await readLocalLlmBaseUrl(io.env);
  if (local.problem !== null) {
    throw new FinetuneUsageError(local.problem);
  }
  const create = io.createAdapter ?? (await import("./live-adapters.js")).createDataRunAdapter;
  const adapter = create({
    provider: "local",
    model: values.model,
    temperature: EVAL_TEMPERATURE,
    maxTokens: EVAL_MAX_TOKENS,
    apiKey: "",
    accountId: "",
    baseUrl: local.baseUrl,
  });

  const problem = await probeToolCalls(adapter);
  if (problem !== null) {
    io.stderr(problem);
    return FINETUNE_EXIT_FAILED;
  }
  const scenarios = (await loadScenarios(set.scenariosDir)).map(({ scenario }) => scenario);
  io.stdout(`Model: ${values.model}, set: ${set.name}`);
  for (const prompt of ["full", "student"] as const) {
    const result = await evalPrompt({
      adapter,
      scenarios,
      prompt,
      coldRuns,
      nonce: randomUUID,
      now: io.clock ?? (() => performance.now()),
      pacing: io.pacing ?? "real",
    });
    formatPromptEval(result).forEach((line) => io.stdout(line));
  }
  return FINETUNE_EXIT_OK;
}
