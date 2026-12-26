import type { ToolDefinition } from "../adapters/types.js";
import {
  PROMPT_VERSION_NAMES,
  PROMPT_VERSION_V4,
  selectSystemPrompt,
  type ContextPlacement,
  type PromptVersionName,
} from "../pipeline/prompt.js";
import { DEFAULT_HISTORY_TOKEN_CAP } from "../runtime/turn-store.js";
import {
  toolDefinitionsFor,
  toolSchemaVersionOf,
  type ToolsVersionName,
} from "../tools/registry.js";

/**
 * G31: the request settings of one prompt version. voice-v3.3 gives the settings of the
 * base commit, so that the eval recordings still replay. voice-v4 gives the shorter prompt,
 * tools-v5, the context lines in a system message before the user message, and a history
 * cap of 600 estimated tokens.
 */
export interface PromptProfile {
  readonly version: PromptVersionName;
  readonly systemPrompt: string;
  readonly promptVersion: string;
  readonly toolsVersion: ToolsVersionName;
  readonly toolDefinitions: readonly ToolDefinition[];
  readonly toolSchemaVersion: string;
  readonly contextPlacement: ContextPlacement;
  readonly historyTokenCap: number;
}

/** The prompt version of the server when PROMPT_VERSION is not set. */
export const DEFAULT_SERVER_PROMPT_VERSION: PromptVersionName = "voice-v4";

/** The history cap of voice-v4, in estimated tokens. */
export const HISTORY_TOKEN_CAP_V4 = 600;

/** The default of HELP_SEARCH for a prompt version: off for voice-v3.3, on for voice-v4. */
export function helpSearchDefaultFor(version: PromptVersionName): boolean {
  return version === PROMPT_VERSION_V4;
}

/** Gives the request settings of a prompt version and a tool combination. */
export function resolvePromptProfile(
  version: PromptVersionName,
  tools: { readonly helpSearch: boolean; readonly actionTool: boolean },
): PromptProfile {
  if (version === PROMPT_VERSION_V4) {
    const selection = selectSystemPrompt({ ...tools, version: PROMPT_VERSION_V4 });
    const toolDefinitions = toolDefinitionsFor({ ...tools, version: "tools-v5" });
    return {
      version,
      systemPrompt: selection.systemPrompt,
      promptVersion: selection.promptVersion,
      toolsVersion: "tools-v5",
      toolDefinitions,
      toolSchemaVersion: toolSchemaVersionOf(toolDefinitions),
      contextPlacement: "before_user",
      historyTokenCap: HISTORY_TOKEN_CAP_V4,
    };
  }
  const selection = selectSystemPrompt(tools);
  const toolDefinitions = toolDefinitionsFor(tools);
  return {
    version,
    systemPrompt: selection.systemPrompt,
    promptVersion: selection.promptVersion,
    toolsVersion: "tools-v4",
    toolDefinitions,
    toolSchemaVersion: toolSchemaVersionOf(toolDefinitions),
    contextPlacement: "system_end",
    historyTokenCap: DEFAULT_HISTORY_TOKEN_CAP,
  };
}

/**
 * Reads PROMPT_VERSION. Not set, empty or only spaces: DEFAULT_SERVER_PROMPT_VERSION.
 * A trimmed "voice-v3.3" or "voice-v4": that version. Each other value throws an Error.
 */
export function parsePromptVersion(
  env: Record<string, string | undefined>,
): PromptVersionName {
  const trimmed = (env.PROMPT_VERSION ?? "").trim();
  if (trimmed === "") {
    return DEFAULT_SERVER_PROMPT_VERSION;
  }
  const match = PROMPT_VERSION_NAMES.find((name) => name === trimmed);
  if (match === undefined) {
    throw new Error(`PROMPT_VERSION must be "voice-v3.3" or "voice-v4", not ${JSON.stringify(trimmed)}`);
  }
  return match;
}
