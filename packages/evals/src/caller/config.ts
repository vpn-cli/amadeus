import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import type { LlmModelEntry } from "@amadeus/server/src/session/types.js";

/**
 * The default caller model. ROADMAP section 5.4: the caller model must not be the primary model
 * under test, and has its own limit of 100 requests per day on the free tier of Groq. It is an
 * open-weight model with the Apache 2.0 licence.
 */
export const DEFAULT_CALLER_MODEL = "openai/gpt-oss-20b";
/** Temperature 0 makes the caller turns as repeatable as possible. */
export const CALLER_TEMPERATURE = 0;
/** Room for the reasoning tokens and the one-line JSON output. */
export const CALLER_MAX_TOKENS = 1024;

/** The model settings of the caller requests. */
export interface CallerConfig {
  readonly model: string;
  readonly temperature: number;
  readonly maxTokens: number;
  readonly reasoningEffort?: string;
  readonly reasoningFormat?: "parsed" | "hidden";
}

/** The caller config is not valid. */
export class CallerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CallerConfigError";
  }
}

/**
 * Gives the caller config. The default model is `DEFAULT_CALLER_MODEL`, and the default model list
 * is `DEFAULT_SESSION_CONFIG.llmModels`. The reasoning options come from the entry of the model list
 * with the same model. Throws `CallerConfigError` if the model is empty or is the primary model
 * under test (`llmModels[0]`).
 */
export function resolveCallerConfig(
  options: { readonly model?: string; readonly llmModels?: readonly LlmModelEntry[] } = {},
): CallerConfig {
  const model = (options.model ?? DEFAULT_CALLER_MODEL).trim();
  const llmModels = options.llmModels ?? DEFAULT_SESSION_CONFIG.llmModels;
  if (model === "") {
    throw new CallerConfigError("The caller model is empty.");
  }
  const primary = llmModels[0]?.model;
  if (primary !== undefined && model === primary) {
    throw new CallerConfigError(
      `The caller model ${model} is the primary model under test. Use a different model as the caller.`,
    );
  }
  const entry = llmModels.find((candidate) => candidate.model === model);
  return {
    model,
    temperature: CALLER_TEMPERATURE,
    maxTokens: CALLER_MAX_TOKENS,
    ...(entry === undefined ? {} : { reasoningEffort: entry.reasoningEffort }),
    ...(entry?.reasoningFormat === undefined ? {} : { reasoningFormat: entry.reasoningFormat }),
  };
}
