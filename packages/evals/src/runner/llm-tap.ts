import type { LlmAdapter, LlmStreamEvent } from "@amadeus/server/src/adapters/types.js";
import type { LlmStreamWithMeta } from "../replay/replay-llm.js";
import type { ToolCallRecord } from "../turn-result.js";

type LlmFinishReason = Extract<LlmStreamEvent, { readonly type: "done" }>["finishReason"];

/** What the LLM gave for one request. */
export interface TappedLlmRequest {
  readonly model: string;
  /** The text of the `token` events, joined. */
  readonly text: string;
  readonly toolCalls: readonly ToolCallRecord[];
  /** The finish reason of the `done` event. `null` if the stream had no `done` event. */
  readonly finishReason: LlmFinishReason | null;
  /** The message of the error that stopped the request. `null` if there was no error. */
  readonly error: string | null;
}

interface MutableTappedRequest {
  model: string;
  text: string;
  toolCalls: ToolCallRecord[];
  finishReason: LlmFinishReason | null;
  error: string | null;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Reads the arguments of a tool call. The LLM gives them as JSON text. Text that is not a JSON
 * object gives an empty object, so a check on the arguments fails.
 */
export function parseToolArguments(argumentsJson: string): Readonly<Record<string, unknown>> {
  if (argumentsJson.trim() === "") {
    return {};
  }
  try {
    const value: unknown = JSON.parse(argumentsJson);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Not JSON: the result is the empty object below.
  }
  return {};
}

async function* tapStream(
  request: MutableTappedRequest,
  source: AsyncIterable<LlmStreamEvent>,
): AsyncGenerator<LlmStreamEvent> {
  try {
    for await (const event of source) {
      if (event.type === "token") {
        request.text += event.text;
      } else if (event.type === "tool_call") {
        request.toolCalls.push({ name: event.name, args: parseToolArguments(event.argumentsJson) });
      } else {
        request.finishReason = event.finishReason;
      }
      yield event;
    }
  } catch (err) {
    request.error = errorText(err);
    throw err;
  }
}

/**
 * Observes the LLM requests of a session. Use `wrap` on each LLM adapter. The tap sends all
 * events and all errors on unchanged, and keeps the text and the tool calls of each request.
 */
export class LlmTap {
  #requests: MutableTappedRequest[] = [];

  /** Gives an adapter with the name and the model of `inner`. */
  wrap(inner: LlmAdapter): LlmAdapter {
    const stream: LlmStreamWithMeta = (messages, tools, signal, meta) => {
      const request: MutableTappedRequest = {
        model: inner.model,
        text: "",
        toolCalls: [],
        finishReason: null,
        error: null,
      };
      this.#requests.push(request);
      try {
        return tapStream(request, (inner.stream as LlmStreamWithMeta).call(inner, messages, tools, signal, meta));
      } catch (err) {
        request.error = errorText(err);
        throw err;
      }
    };
    return { name: inner.name, model: inner.model, stream };
  }

  /** Gives the requests since the last call, in the sequence of their start. Then the tap forgets them. */
  takeRequests(): readonly TappedLlmRequest[] {
    const taken = this.#requests;
    this.#requests = [];
    return taken.map((request) => ({ ...request, toolCalls: [...request.toolCalls] }));
  }
}
