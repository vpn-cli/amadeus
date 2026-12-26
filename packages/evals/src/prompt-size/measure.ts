import type { LlmMessage, ToolDefinition } from "@amadeus/server/src/adapters/types.js";
import { resolvePromptProfile } from "@amadeus/server/src/agent/prompt-profile.js";
import type { PromptVersionName } from "@amadeus/server/src/pipeline/prompt.js";
import { estimateMessageTokens } from "@amadeus/server/src/runtime/turn-store.js";
import { CANCEL_ORDER_TOOL_NAME } from "@amadeus/server/src/tools/cancel-order.js";
import { SEARCH_HELP_TOOL_NAME } from "@amadeus/server/src/tools/search-help.js";
import type { Recording } from "../replay/recording-store.js";
import { type LlmRequest, normalizeLlmRequest } from "../replay/request-key.js";

/**
 * A keyless and deterministic measure of the input size of LLM requests. It rebuilds the recorded
 * requests with each prompt version and counts characters. It sends no request and reads no key.
 */

/** The optional tools of a request. */
export interface RequestTools {
  readonly helpSearch: boolean;
  readonly actionTool: boolean;
}

/** The label of the recordings folder in the CONFIG line, relative to packages/evals. */
export const PROMPT_SIZE_RECORDINGS_LABEL = "recordings/conversation";

const OLD_VERSION: PromptVersionName = "voice-v3.3";
const NEW_VERSION: PromptVersionName = "voice-v4";

/** The JSON text of one tool definition, as the request size counts it. */
function toolText(tool: ToolDefinition): string {
  return JSON.stringify({
    name: tool.name,
    description: tool.description,
    parametersJsonSchema: tool.parametersJsonSchema,
  });
}

function toolChars(tools: readonly ToolDefinition[]): number {
  return tools.reduce((sum, tool) => sum + toolText(tool).length, 0);
}

/**
 * The input size of a request, in characters: the content of each message, the name and the
 * arguments JSON of each tool call, and the JSON text of each tool definition.
 */
export function requestChars(request: {
  readonly messages: readonly LlmMessage[];
  readonly tools: readonly ToolDefinition[];
}): number {
  let sum = 0;
  for (const message of request.messages) {
    sum += message.content?.length ?? 0;
    for (const call of message.tool_calls ?? []) {
      sum += call.name.length + call.argumentsJson.length;
    }
  }
  return sum + toolChars(request.tools);
}

/** The optional tools of a recorded request, from the names of its tool definitions. */
export function toolsOfRequest(request: LlmRequest): RequestTools {
  return {
    helpSearch: request.tools.some((tool) => tool.name === SEARCH_HELP_TOOL_NAME),
    actionTool: request.tools.some((tool) => tool.name === CANCEL_ORDER_TOOL_NAME),
  };
}

function lastUserIndex(messages: readonly LlmMessage[]): number {
  return messages.map((message) => message.role).lastIndexOf("user");
}

/**
 * Rebuilds a recorded voice-v3.3 request with the system prompt, the tools and the place of the
 * context lines of `version` and `tools`. The context lines come from the recorded system message,
 * after the voice-v3.3 prompt of the tools of the recorded request. The history, the user message
 * and the tool messages stay the same. Throws if the recorded request does not have this form.
 */
export function rebuildRequest(recorded: LlmRequest, version: PromptVersionName, tools: RequestTools): LlmRequest {
  const oldPrompt = resolvePromptProfile(OLD_VERSION, toolsOfRequest(recorded)).systemPrompt;
  const first = recorded.messages[0];
  const prefix = `${oldPrompt}\n\n`;
  if (first?.role !== "system" || typeof first.content !== "string" || !first.content.startsWith(prefix)) {
    throw new Error("The first message of the recorded request is not the voice-v3.3 system prompt of its tools.");
  }
  const contextLines = first.content.slice(prefix.length);
  if (contextLines === "") {
    throw new Error("The recorded system message has no context lines after the voice-v3.3 prompt.");
  }
  const userIndex = lastUserIndex(recorded.messages);
  if (userIndex < 1) {
    throw new Error("The recorded request has no user message after the system message.");
  }

  const history = recorded.messages.slice(1, userIndex);
  const rest = recorded.messages.slice(userIndex);
  const profile = resolvePromptProfile(version, tools);
  const messages: LlmMessage[] =
    profile.contextPlacement === "before_user"
      ? [
          { role: "system", content: profile.systemPrompt },
          ...history,
          { role: "system", content: contextLines },
          ...rest,
        ]
      : [{ role: "system", content: `${profile.systemPrompt}\n\n${contextLines}` }, ...history, ...rest];

  return normalizeLlmRequest({
    model: recorded.model,
    toolChoice: recorded.toolChoice,
    messages,
    tools: profile.toolDefinitions,
  });
}

/**
 * The estimated tokens of the history of a request: `estimateMessageTokens` of each message after
 * the first message and before the last user message.
 */
export function historyTokensOf(request: LlmRequest): number {
  const userIndex = lastUserIndex(request.messages);
  if (userIndex < 1) {
    return 0;
  }
  return request.messages.slice(1, userIndex).reduce((sum, message) => sum + estimateMessageTokens(message), 0);
}

interface Stats {
  readonly n: number;
  readonly mean: number;
  readonly median: number;
  readonly min: number;
  readonly max: number;
}

function statsOf(values: readonly number[]): Stats {
  if (values.length === 0) {
    throw new Error("No request to measure.");
  }
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  return {
    n: sorted.length,
    mean: sorted.reduce((sum, value) => sum + value, 0) / sorted.length,
    median,
    min: sorted[0]!,
    max: sorted[sorted.length - 1]!,
  };
}

const fixed1 = (value: number): string => value.toFixed(1);

interface ToolsCase {
  readonly label: "default" | "help" | "action" | "help+action";
  readonly tools: RequestTools;
}

const TOOLS_CASES: readonly ToolsCase[] = [
  { label: "default", tools: { helpSearch: false, actionTool: false } },
  { label: "help", tools: { helpSearch: true, actionTool: false } },
  { label: "action", tools: { helpSearch: false, actionTool: true } },
  { label: "help+action", tools: { helpSearch: true, actionTool: true } },
];

/**
 * The request-size report of some recordings, as text lines. Each request is rebuilt with
 * voice-v3.3 (before) and voice-v4 (after), first with the default tools and then with the help
 * and action tools. The unit of a size is characters (see `requestChars`).
 */
export function promptSizeReport(files: readonly Recording[]): readonly string[] {
  const requests = files.flatMap((recording) => recording.entries.map((entry) => entry.request));
  const lines: string[] = [
    `CONFIG recordings=${PROMPT_SIZE_RECORDINGS_LABEL} files=${files.length} requests=${requests.length} unit=characters`,
  ];

  const meanOf: Record<string, Stats> = {};
  for (const toolsCase of TOOLS_CASES.filter((c) => c.label === "default" || c.label === "help+action")) {
    const before = statsOf(requests.map((r) => requestChars(rebuildRequest(r, OLD_VERSION, toolsCase.tools))));
    const after = statsOf(requests.map((r) => requestChars(rebuildRequest(r, NEW_VERSION, toolsCase.tools))));
    meanOf[toolsCase.label] = before;
    meanOf[`${toolsCase.label}/after`] = after;
    for (const [version, stats] of [
      [OLD_VERSION, before],
      [NEW_VERSION, after],
    ] as const) {
      lines.push(
        `SIZE tools=${toolsCase.label} version=${version} n=${stats.n} unit=characters ` +
          `mean=${fixed1(stats.mean)} median=${fixed1(stats.median)} min=${stats.min} max=${stats.max}`,
      );
    }
    const changePct = ((after.mean - before.mean) / before.mean) * 100;
    lines.push(`CHANGE tools=${toolsCase.label} n=${before.n} unit=characters mean_change_pct=${fixed1(changePct)}`);
  }

  for (const toolsCase of TOOLS_CASES) {
    for (const version of [OLD_VERSION, NEW_VERSION]) {
      const profile = resolvePromptProfile(version, toolsCase.tools);
      lines.push(
        `FIXED tools=${toolsCase.label} version=${version} system_chars=${profile.systemPrompt.length} ` +
          `tool_chars=${toolChars(profile.toolDefinitions)}`,
      );
    }
  }

  const history = requests.map(historyTokensOf);
  const capOld = resolvePromptProfile(OLD_VERSION, TOOLS_CASES[0]!.tools).historyTokenCap;
  const capNew = resolvePromptProfile(NEW_VERSION, TOOLS_CASES[0]!.tools).historyTokenCap;
  const overCapNew = history.filter((tokens) => tokens > capNew).length;
  lines.push(
    `HISTORY n=${history.length} unit=estimated_tokens max=${history.length === 0 ? 0 : Math.max(...history)} ` +
      `cap_v3.3=${capOld} cap_v4=${capNew} over_cap_v4=${overCapNew}`,
  );

  const before = meanOf["default"]!;
  const after = meanOf["default/after"]!;
  lines.push(
    `RESULT tools=default n=${before.n} unit=characters before=${OLD_VERSION} after=${NEW_VERSION} ` +
      `mean_before=${fixed1(before.mean)} mean_after=${fixed1(after.mean)} dropped_turn_requests=${overCapNew}`,
  );
  return lines;
}
