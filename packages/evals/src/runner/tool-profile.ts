import type { ToolDefinition } from "@amadeus/server/src/adapters/types.js";
import { selectSystemPrompt } from "@amadeus/server/src/pipeline/prompt.js";
import { loadHelpCorpus } from "@amadeus/server/src/tools/help/corpus.js";
import { createLexicalHelpRetriever } from "@amadeus/server/src/tools/help/lexical-retriever.js";
import type { HelpRetriever } from "@amadeus/server/src/tools/help/retriever.js";
import {
  AppToolExecutor,
  type AppToolExecutorOptions,
  toolDefinitionsFor,
  toolSchemaVersionOf,
} from "@amadeus/server/src/tools/registry.js";
import type { ScenarioTools } from "../scenario.js";

/**
 * The tools, the system prompt and the tool executor of a session with the given optional tools.
 * Each value comes from the functions that `apps/server/src/adapters/factory.ts` uses with
 * HELP_SEARCH and ACTION_TOOL. The eval does not keep a copy of a prompt or of a tool definition.
 */
export interface ToolProfile {
  readonly helpSearch: boolean;
  readonly actionTool: boolean;
  /** The base system prompt of the session (`selectSystemPrompt`). */
  readonly systemPrompt: string;
  /** The version label of `systemPrompt`. */
  readonly promptVersion: string;
  /** The tool definitions that the LLM gets (`toolDefinitionsFor`). */
  readonly toolDefinitions: readonly ToolDefinition[];
  /** The version label of `toolDefinitions` (`toolSchemaVersionOf`). */
  readonly toolSchemaVersion: string;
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

/** Gives the tool profile of a session with the given optional tools. */
export function resolveToolProfile(tools: ScenarioTools): ToolProfile {
  const helpSearch = tools.helpSearch;
  const actionTool = tools.actionTool;
  const { systemPrompt, promptVersion } = selectSystemPrompt({ helpSearch, actionTool });
  const toolDefinitions = toolDefinitionsFor({ helpSearch, actionTool });
  const retriever = helpSearch ? helpRetriever() : undefined;

  return {
    helpSearch,
    actionTool,
    systemPrompt,
    promptVersion,
    toolDefinitions,
    toolSchemaVersion: toolSchemaVersionOf(toolDefinitions),
    createToolExecutor: (orders) =>
      new AppToolExecutor({
        ...(orders !== undefined ? { orders } : {}),
        ...(retriever !== undefined ? { helpRetriever: retriever } : {}),
        ...(actionTool ? { actionTool: true } : {}),
      }),
  };
}
