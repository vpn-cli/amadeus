import {
  AdapterError,
  type AdapterScheduler,
  type LlmAdapter,
  type LlmMessage,
  type LlmStreamEvent,
  type ToolDefinition,
} from "../types.js";

export interface ScriptedLlmToolCall {
  readonly id: string;
  readonly name: string;
  readonly argumentsJson: string;
}

export type ScriptedLlmResponse =
  | {
      readonly kind: "reply";
      readonly text: string;
      /** If given, one `token` event for each entry; `text` is then not used. */
      readonly tokens?: readonly string[];
      readonly latencyMs?: number;
    }
  | {
      readonly kind: "tool_call";
      readonly calls: readonly ScriptedLlmToolCall[];
      readonly preToolText?: string;
      /** If given, one `token` event for each entry before the tool calls; `preToolText` is then not used. */
      readonly preToolTokens?: readonly string[];
      readonly latencyMs?: number;
    }
  | {
      readonly kind: "error";
      readonly error: AdapterError;
      readonly latencyMs?: number;
      readonly throwSync?: boolean;
      readonly afterFirstToken?: string;
    };

export interface RecordedLlmCall {
  readonly callIndex: number;
  readonly model: string;
  readonly messages: readonly LlmMessage[];
  readonly tools: readonly ToolDefinition[];
  readonly toolChoice?: "auto" | "required";
}

export interface FakeLlmOptions {
  readonly scheduler: AdapterScheduler;
  readonly model?: string;
  readonly responses?: readonly ScriptedLlmResponse[];
  readonly handler?: (
    messages: readonly LlmMessage[],
    tools: readonly ToolDefinition[],
    callIndex: number,
  ) => ScriptedLlmResponse;
  readonly defaultLatencyMs?: number;
}

function waitWithAbort(
  scheduler: AdapterScheduler,
  delayMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) {
    return Promise.resolve(false);
  }
  if (delayMs <= 0) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      cancel();
      resolve(false);
    };
    const cancel = scheduler.schedule(delayMs, () => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    });
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function cloneMessages(messages: readonly LlmMessage[]): readonly LlmMessage[] {
  return messages.map((m) => ({
    ...m,
    ...(m.tool_calls
      ? { tool_calls: m.tool_calls.map((tc) => ({ ...tc })) }
      : {}),
  }));
}

/**
 * Scriptable non-streaming FakeLlm implementing LlmAdapter with AbortSignal support.
 */
export class FakeLlmAdapter implements LlmAdapter {
  readonly name = "fake-llm";
  readonly model: string;
  readonly #scheduler: AdapterScheduler;
  readonly #responses: ScriptedLlmResponse[];
  readonly #handler:
    | ((
        messages: readonly LlmMessage[],
        tools: readonly ToolDefinition[],
        callIndex: number,
      ) => ScriptedLlmResponse)
    | undefined;
  readonly #defaultLatencyMs: number;
  readonly recordedCalls: RecordedLlmCall[] = [];

  constructor(options: FakeLlmOptions) {
    this.#scheduler = options.scheduler;
    this.model = options.model ?? "fake-qwen";
    this.#responses = [...(options.responses ?? [])];
    this.#handler = options.handler;
    this.#defaultLatencyMs = options.defaultLatencyMs ?? 20;
  }

  stream(
    messages: readonly LlmMessage[],
    tools: readonly ToolDefinition[],
    signal: AbortSignal,
    meta?: { readonly toolChoice?: "auto" | "required" },
  ): AsyncIterable<LlmStreamEvent> {
    const callIndex = this.recordedCalls.length;
    this.recordedCalls.push({
      callIndex,
      model: this.model,
      messages: cloneMessages(messages),
      tools: [...tools],
      ...(meta?.toolChoice !== undefined ? { toolChoice: meta.toolChoice } : {}),
    });

    const script =
      this.#responses.shift() ??
      this.#handler?.(messages, tools, callIndex) ?? {
        kind: "reply" as const,
        text: "Okay.",
      };

    if (script.kind === "error" && script.throwSync) {
      throw script.error;
    }

    const scheduler = this.#scheduler;
    const defaultLatencyMs = this.#defaultLatencyMs;

    return {
      async *[Symbol.asyncIterator](): AsyncIterator<LlmStreamEvent> {
        const latencyMs = script.latencyMs ?? defaultLatencyMs;

        if (script.kind === "error") {
          if (script.afterFirstToken !== undefined) {
            yield { type: "token", text: script.afterFirstToken };
          }
          const ok = await waitWithAbort(scheduler, latencyMs, signal);
          if (!ok) {
            yield { type: "done", finishReason: "abort" };
            return;
          }
          throw script.error;
        }

        const ok = await waitWithAbort(scheduler, latencyMs, signal);
        if (!ok) {
          yield { type: "done", finishReason: "abort" };
          return;
        }

        if (script.kind === "reply") {
          for (const text of script.tokens ?? [script.text]) {
            if (text.length > 0) {
              yield { type: "token", text };
            }
          }
          yield {
            type: "done",
            finishReason: "stop",
            usage: { promptTokens: 20, completionTokens: 10 },
          };
          return;
        }

        if (script.preToolTokens !== undefined) {
          for (const text of script.preToolTokens) {
            yield { type: "token", text };
          }
        } else if (script.preToolText !== undefined && script.preToolText.length > 0) {
          yield { type: "token", text: script.preToolText };
        }
        for (const call of script.calls) {
          yield {
            type: "tool_call",
            id: call.id,
            name: call.name,
            argumentsJson: call.argumentsJson,
          };
        }
        yield {
          type: "done",
          finishReason: "tool_calls",
          usage: { promptTokens: 25, completionTokens: 12 },
        };
      },
    };
  }
}
