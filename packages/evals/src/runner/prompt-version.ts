import type { PromptVersionName } from "@amadeus/server/src/pipeline/prompt.js";

/**
 * The prompt version of each eval session: the system prompt, the tool definitions, the place of
 * the context lines and the history cap come from `resolvePromptProfile` with this version.
 *
 * "voice-v3.3" gives the requests of the recordings in packages/evals/recordings, so these
 * recordings replay with no change. The server default is "voice-v4". To move the evals to
 * "voice-v4", change this line, then do the live record run (packages/evals/README.md, section
 * "Prompt version of the eval sessions").
 */
export const EVAL_PROMPT_VERSION: PromptVersionName = "voice-v3.3";
