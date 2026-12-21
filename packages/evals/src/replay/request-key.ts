import { createHash } from "node:crypto";
import type { LlmMessage, ToolDefinition } from "@amadeus/server/src/adapters/types.js";
import { canonicalJson } from "../canonical-json.js";

export type LlmToolChoice = "auto" | "required";

/** The tool choice of a request that gives none. The Groq adapter uses the same default. */
export const DEFAULT_TOOL_CHOICE: LlmToolChoice = "auto";

/** The parts of one LLM request that can change the response. A recording stores this object. */
export interface LlmRequest {
  readonly model: string;
  readonly toolChoice: LlmToolChoice;
  readonly messages: readonly LlmMessage[];
  readonly tools: readonly ToolDefinition[];
}

function contractMessage(message: LlmMessage): LlmMessage {
  return {
    role: message.role,
    content: message.content,
    ...(message.tool_call_id !== undefined ? { tool_call_id: message.tool_call_id } : {}),
    ...(message.tool_calls !== undefined
      ? {
          tool_calls: message.tool_calls.map((call) => ({
            id: call.id,
            name: call.name,
            argumentsJson: call.argumentsJson,
          })),
        }
      : {}),
  };
}

function contractTool(tool: ToolDefinition): ToolDefinition {
  return { name: tool.name, description: tool.description, parametersJsonSchema: tool.parametersJsonSchema };
}

/**
 * Gives a copy of a request that holds plain JSON data only. The copy has only the fields of the
 * adapter contract (`LlmMessage`, `ToolDefinition`), in a fixed sequence. A later change to the
 * input does not change the copy.
 */
export function normalizeLlmRequest(request: LlmRequest): LlmRequest {
  return JSON.parse(
    JSON.stringify({
      model: request.model,
      toolChoice: request.toolChoice,
      messages: request.messages.map(contractMessage),
      tools: request.tools.map(contractTool),
    }),
  ) as LlmRequest;
}

/** Makes the normalized request object for one call of `LlmAdapter.stream`. */
export function buildLlmRequest(
  model: string,
  messages: readonly LlmMessage[],
  tools: readonly ToolDefinition[],
  toolChoice: LlmToolChoice = DEFAULT_TOOL_CHOICE,
): LlmRequest {
  return normalizeLlmRequest({ model, toolChoice, messages, tools });
}

/**
 * The key of a request: the SHA-256 hash (64 hexadecimal characters) of the canonical JSON of the
 * normalized request. Two requests have the same key if, and only if, their model, tool choice,
 * messages and tools are equal. The sequence of the keys in an object has no effect, and a field
 * that is not in the adapter contract has no effect.
 */
export function llmRequestKey(request: LlmRequest): string {
  return createHash("sha256").update(canonicalJson(normalizeLlmRequest(request)), "utf8").digest("hex");
}

function messageLabel(index: number, message: LlmMessage | undefined): string {
  return message === undefined ? `message ${index}` : `message ${index} (${message.role})`;
}

/**
 * Gives the first part of `actual` that is different from `recorded`, as a short phrase for an
 * error message. Gives `null` if the two requests are equal.
 */
export function describeRequestDifference(recorded: LlmRequest, actual: LlmRequest): string | null {
  if (recorded.model !== actual.model) {
    return `the model (recorded ${JSON.stringify(recorded.model)}, now ${JSON.stringify(actual.model)})`;
  }
  if (recorded.toolChoice !== actual.toolChoice) {
    return `the tool choice (recorded ${JSON.stringify(recorded.toolChoice)}, now ${JSON.stringify(actual.toolChoice)})`;
  }
  if (canonicalJson(recorded.tools) !== canonicalJson(actual.tools)) {
    return "the tool definitions";
  }
  const sharedCount = Math.min(recorded.messages.length, actual.messages.length);
  for (let index = 0; index < sharedCount; index += 1) {
    if (canonicalJson(recorded.messages[index]) !== canonicalJson(actual.messages[index])) {
      return messageLabel(index, actual.messages[index]);
    }
  }
  if (recorded.messages.length !== actual.messages.length) {
    return `the number of messages (recorded ${recorded.messages.length}, now ${actual.messages.length})`;
  }
  return null;
}
