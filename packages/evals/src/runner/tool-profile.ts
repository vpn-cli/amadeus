import type { ToolDefinition } from "@amadeus/server/src/adapters/types.js";
import { resolvePromptProfile } from "@amadeus/server/src/agent/prompt-profile.js";
import type { ContextPlacement, PromptVersionName } from "@amadeus/server/src/pipeline/prompt.js";
import { loadHelpCorpus } from "@amadeus/server/src/tools/help/corpus.js";
import { createLexicalHelpRetriever } from "@amadeus/server/src/tools/help/lexical-retriever.js";
import type { HelpRetriever } from "@amadeus/server/src/tools/help/retriever.js";
import {
  AppToolExecutor,
  type AppToolExecutorOptions,
  type ToolsVersionName,
} from "@amadeus/server/src/tools/registry.js";
import type { ScenarioTools } from "../scenario.js";
import { EVAL_PROMPT_VERSION } from "./prompt-version.js";

/**
 * The request settings and the tool executor of a session with the given optional tools and prompt
 * version. Each value comes from `resolvePromptProfile`, the function that
 * `apps/server/src/adapters/factory.ts` uses with PROMPT_VERSION, HELP_SEARCH and ACTION_TOOL.
 * The eval does not keep a copy of a prompt or of a tool definition.
 */
export interface ToolProfile {
  readonly helpSearch: boolean;
  readonly actionTool: boolean;
  /** The prompt version of the session (`EVAL_PROMPT_VERSION` by default). */
  readonly promptVersionName: PromptVersionName;
  /** The base system prompt of the session. */
  readonly systemPrompt: string;
  /** The version label of `systemPrompt`, for example "voice-v3.3+help-v1". */
  readonly promptVersion: string;
  /** The tool definitions that the LLM gets. */
  readonly toolDefinitions: readonly ToolDefinition[];
  /** The version of the definition lists ("tools-v4" or "tools-v5"). */
  readonly toolsVersion: ToolsVersionName;
  /** The version label of `toolDefinitions`, for example "tools-v4+help-v1". */
  readonly toolSchemaVersion: string;
  /** Where the time line and the known order IDs line go in a request. */
  readonly contextPlacement: ContextPlacement;
  /** The history cap of a request, in estimated tokens. */
  readonly historyTokenCap: number;
  /**
   * Makes a new tool executor for one session. Make one for each session: `cancel_order` changes
   * the orders of its own executor only. Not given `orders`: the seeded orders of the server.
   */
  createToolExecutor(orders?: AppToolExecutorOptions["orders"]): AppToolExecutor;
}

let sharedHelpRetriever: HelpRetriever | undefined;

/**
 * The lexical retriever of the server on the help corpus of the server, as factory.ts makes it.
 * The retriever keeps no state of a call, so the process uses one retriever for all sessions.
 */
function helpRetriever(): HelpRetriever {
  sharedHelpRetriever ??= createLexicalHelpRetriever(loadHelpCorpus().articles);
  return sharedHelpRetriever;
}

/** Gives the tool profile of a session with the given optional tools and prompt version. */
export function resolveToolProfile(
  tools: ScenarioTools,
  version: PromptVersionName = EVAL_PROMPT_VERSION,
): ToolProfile {
  const helpSearch = tools.helpSearch;
  const actionTool = tools.actionTool;
  const profile = resolvePromptProfile(version, { helpSearch, actionTool });
  const retriever = helpSearch ? helpRetriever() : undefined;
  const toolsVersion = profile.toolsVersion;

  return {
    helpSearch,
    actionTool,
    promptVersionName: version,
    systemPrompt: profile.systemPrompt,
    promptVersion: profile.promptVersion,
    toolDefinitions: profile.toolDefinitions,
    toolsVersion,
    toolSchemaVersion: profile.toolSchemaVersion,
    contextPlacement: profile.contextPlacement,
    historyTokenCap: profile.historyTokenCap,
    createToolExecutor: (orders) =>
      new AppToolExecutor({
        ...(orders !== undefined ? { orders } : {}),
        ...(retriever !== undefined ? { helpRetriever: retriever } : {}),
        ...(actionTool ? { actionTool: true } : {}),
        toolsVersion,
      }),
  };
}
