import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import type { LlmModelEntry } from "@amadeus/server/src/session/types.js";

/**
 * The default judge model. ROADMAP section 5.4: the judge model must not be the primary model under
 * test, and has its own limit of 100 requests per day.
 */
export const DEFAULT_JUDGE_MODEL = "openai/gpt-oss-120b";
/** Temperature 0 makes the verdicts as repeatable as possible. */
export const JUDGE_TEMPERATURE = 0;
/** Room for the reasoning tokens and the one-line JSON output. */
export const JUDGE_MAX_TOKENS = 1024;

/** The model settings of the judge requests. */
export interface JudgeConfig {
  readonly model: string;
  readonly temperature: number;
  readonly maxTokens: number;
  readonly reasoningEffort?: string;
  readonly reasoningFormat?: "parsed" | "hidden";
}

/** The judge config is not valid. */
export class JudgeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JudgeConfigError";
  }
}

/**
 * Gives the judge config. The default model is `DEFAULT_JUDGE_MODEL`, and the default model list is
 * `DEFAULT_SESSION_CONFIG.llmModels`. The reasoning options come from the entry of the model list
 * with the same model. Throws `JudgeConfigError` if the model is empty or is the primary model under
 * test (`llmModels[0]`).
 */
export function resolveJudgeConfig(
  options: { readonly model?: string; readonly llmModels?: readonly LlmModelEntry[] } = {},
): JudgeConfig {
  const model = (options.model ?? DEFAULT_JUDGE_MODEL).trim();
  const llmModels = options.llmModels ?? DEFAULT_SESSION_CONFIG.llmModels;
  if (model === "") {
    throw new JudgeConfigError("The judge model is empty.");
  }
  const primary = llmModels[0]?.model;
  if (primary !== undefined && model === primary) {
    throw new JudgeConfigError(
      `The judge model ${model} is the primary model under test. Use a different model as the judge.`,
    );
  }
  const entry = llmModels.find((candidate) => candidate.model === model);
  return {
    model,
    temperature: JUDGE_TEMPERATURE,
    maxTokens: JUDGE_MAX_TOKENS,
    ...(entry === undefined ? {} : { reasoningEffort: entry.reasoningEffort }),
    ...(entry?.reasoningFormat === undefined ? {} : { reasoningFormat: entry.reasoningFormat }),
  };
}
