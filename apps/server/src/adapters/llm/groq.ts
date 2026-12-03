import { Agent, fetch as undiciFetch, type Dispatcher } from "undici";
import {
  AdapterError,
  type LlmAdapter,
  type LlmMessage,
  type LlmStreamEvent,
  type ToolDefinition,
} from "../types.js";

const DEFAULT_GROQ_BASE_URL = "https://api.groq.com/openai/v1";

export interface GroqStreamLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
  info?(obj: Record<string, unknown>, msg: string): void;
}

export interface GroqStreamDiagnostics {
  readonly contentChars: number;
  readonly reasoningChars: number;
  readonly toolCallCount: number;
  readonly finishReason: string | null;
}

export interface GroqLlmAdapterOptions {
  readonly apiKey: string;
  readonly model: string;
  readonly reasoningEffort?: string;
  readonly reasoningFormat?: "parsed" | "hidden";
  readonly baseUrl?: string;
  readonly dispatcher?: Dispatcher;
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly promptVersion?: string;
  readonly logger?: GroqStreamLogger;
}

interface SseEvent {
  readonly event?: string;
  readonly data: string;
}

/**
 * Creates a shared HTTP/2 connection pool (`allowH2: true`) for Groq calls.
 */
export function createGroqHttpAgent(): Agent {
  return new Agent({
    allowH2: true,
    connect: { timeout: 5_000 },
  });
}

class IncrementalSseParser {
  readonly #decoder = new TextDecoder("utf-8", { fatal: false });
  #lineBuffer = "";
  #eventName: string | undefined;
  #dataLines: string[] = [];

  push(chunk: Uint8Array): SseEvent[] {
    const text = this.#decoder.decode(chunk, { stream: true });
    if (text.length === 0) {
      return [];
    }
    this.#lineBuffer += text;
    return this.drainLines(false);
  }

  flush(): SseEvent[] {
    const tail = this.#decoder.decode();
    if (tail.length > 0) {
      this.#lineBuffer += tail;
    }
    const events = this.drainLines(true);
    const trailing = this.dispatchEvent();
    if (trailing !== undefined) {
      events.push(trailing);
    }
    return events;
  }

  private drainLines(isFlush: boolean): SseEvent[] {
    const events: SseEvent[] = [];
    let start = 0;

    while (start < this.#lineBuffer.length) {
      const lfIndex = this.#lineBuffer.indexOf("\n", start);
      if (lfIndex === -1) {
        break;
      }
      let line = this.#lineBuffer.slice(start, lfIndex);
      if (line.endsWith("\r")) {
        line = line.slice(0, -1);
      }
      start = lfIndex + 1;
      const evt = this.processLine(line);
      if (evt !== undefined) {
        events.push(evt);
      }
    }

    this.#lineBuffer = this.#lineBuffer.slice(start);

    if (isFlush && this.#lineBuffer.length > 0) {
      let line = this.#lineBuffer;
      if (line.endsWith("\r")) {
        line = line.slice(0, -1);
      }
      this.#lineBuffer = "";
      const evt = this.processLine(line);
      if (evt !== undefined) {
        events.push(evt);
      }
    }

    return events;
  }

  private processLine(line: string): SseEvent | undefined {
    if (line.length === 0) {
      return this.dispatchEvent();
    }
    if (line.startsWith(":")) {
      return undefined;
    }
    const colonIndex = line.indexOf(":");
    const field = colonIndex === -1 ? line : line.slice(0, colonIndex);
    let value = colonIndex === -1 ? "" : line.slice(colonIndex + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }

    if (field === "data") {
      this.#dataLines.push(value);
    } else if (field === "event") {
      this.#eventName = value;
    }
    return undefined;
  }

  private dispatchEvent(): SseEvent | undefined {
    if (this.#dataLines.length === 0) {
      this.#eventName = undefined;
      return undefined;
    }
    const evt: SseEvent = {
      ...(this.#eventName !== undefined ? { event: this.#eventName } : {}),
      data: this.#dataLines.join("\n"),
    };
    this.#eventName = undefined;
    this.#dataLines = [];
    return evt;
  }
}

/**
 * Strips `<think>...</think>` inline reasoning blocks across streamed token deltas.
 */
class ThinkTagFilter {
  #inThink = false;
  #carry = "";
  #strippedChars = 0;

  get strippedChars(): number {
    return this.#strippedChars;
  }

  push(chunk: string): string {
    let text = this.#carry + chunk;
    this.#carry = "";
    let out = "";

    while (text.length > 0) {
      if (this.#inThink) {
        const closeIdx = text.indexOf("</think>");
        if (closeIdx === -1) {
          const keep = Math.min(text.length, 7);
          this.#strippedChars += text.length - keep;
          this.#carry = text.slice(text.length - keep);
          return out;
        }
        this.#strippedChars += closeIdx + "</think>".length;
        text = text.slice(closeIdx + "</think>".length);
        this.#inThink = false;
        continue;
      }

      const openIdx = text.indexOf("<think>");
      if (openIdx === -1) {
        const lastLt = text.lastIndexOf("<");
        if (lastLt !== -1 && "<think>".startsWith(text.slice(lastLt))) {
          out += text.slice(0, lastLt);
          this.#carry = text.slice(lastLt);
        } else {
          out += text;
        }
        return out;
      }

      out += text.slice(0, openIdx);
      this.#strippedChars += "<think>".length;
      text = text.slice(openIdx + "<think>".length);
      this.#inThink = true;
    }

    return out;
  }

  flush(): string {
    if (this.#inThink) {
      this.#strippedChars += this.#carry.length;
      this.#carry = "";
      return "";
    }
    const rest = this.#carry;
    this.#carry = "";
    return rest;
  }
}

interface RawGroqError {
  readonly message?: unknown;
  readonly code?: unknown;
}

interface RawGroqToolCallDelta {
  readonly index?: number;
  readonly id?: string;
  readonly function?: {
    readonly name?: string;
    readonly arguments?: string;
  };
}

interface RawGroqChunk {
  readonly error?: RawGroqError | string;
  readonly choices?: ReadonlyArray<{
    readonly finish_reason?: string | null;
    readonly delta?: {
      readonly content?: string | null;
      readonly reasoning?: string | null;
      readonly reasoning_content?: string | null;
      readonly thought?: string | null;
      readonly thinking?: string | null;
      readonly tool_calls?: ReadonlyArray<RawGroqToolCallDelta>;
    };
  }>;
  readonly usage?: {
    readonly prompt_tokens?: number;
    readonly completion_tokens?: number;
    readonly queue_time?: number;
    readonly prompt_time?: number;
    readonly completion_time?: number;
  };
  readonly x_groq?: {
    readonly usage?: {
      readonly prompt_tokens?: number;
      readonly completion_tokens?: number;
      readonly queue_time?: number;
      readonly prompt_time?: number;
      readonly completion_time?: number;
    };
  };
}

interface MutableToolCall {
  readonly index: number;
  id: string;
  name: string;
  argumentsJson: string;
}

function serializeMessages(
  messages: readonly LlmMessage[],
): ReadonlyArray<Record<string, unknown>> {
  return messages.map((m) => {
    const base: Record<string, unknown> = {
      role: m.role,
      content: m.content,
    };
    if (m.tool_call_id !== undefined) {
      base.tool_call_id = m.tool_call_id;
    }
    if (m.tool_calls !== undefined && m.tool_calls.length > 0) {
      base.tool_calls = m.tool_calls.map((tc) => ({
        id: tc.id,
        type: "function",
        function: {
          name: tc.name,
          arguments: tc.argumentsJson,
        },
      }));
    }
    return base;
  });
}

function serializeTools(
  tools: readonly ToolDefinition[],
): ReadonlyArray<Record<string, unknown>> {
  return tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parametersJsonSchema,
    },
  }));
}

function mapHttpError(statusCode: number, rawBody: string): AdapterError {
  let codeStr: string | undefined;
  let message = `Groq API HTTP ${statusCode}`;

  try {
    const parsed = JSON.parse(rawBody) as {
      error?: { code?: unknown; message?: unknown };
      code?: unknown;
      message?: unknown;
    };
    const errObj = parsed.error ?? parsed;
    if (typeof errObj.code === "string") {
      codeStr = errObj.code;
    }
    if (typeof errObj.message === "string" && errObj.message.trim().length > 0) {
      message = errObj.message;
    }
  } catch {
    if (rawBody.trim().length > 0) {
      message = `${message}: ${rawBody.slice(0, 200)}`;
    }
  }

  if (statusCode === 401 || statusCode === 403) {
    return new AdapterError({
      stage: "llm",
      code: "llm_auth_error",
      message,
      retryable: false,
      statusCode,
    });
  }

  if (codeStr === "tool_use_failed") {
    return new AdapterError({
      stage: "llm",
      code: "llm_tool_use_failed",
      message,
      retryable: true,
      statusCode,
    });
  }

  if (statusCode === 400 || statusCode === 404 || statusCode === 422) {
    return new AdapterError({
      stage: "llm",
      code: "llm_bad_request",
      message,
      retryable: false,
      statusCode,
    });
  }

  if (statusCode === 429) {
    return new AdapterError({
      stage: "llm",
      code: "llm_rate_limit",
      message,
      retryable: true,
      statusCode,
    });
  }

  return new AdapterError({
    stage: "llm",
    code: "llm_error",
    message,
    retryable: true,
    statusCode,
  });
}

function mapFinishReason(
  rawReason: string | null,
  hasToolCalls: boolean,
): "stop" | "tool_calls" | "length" {
  if (rawReason === "length") {
    return "length";
  }
  if (rawReason === "tool_calls" || hasToolCalls) {
    return "tool_calls";
  }
  return "stop";
}

function isAbortError(err: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) {
    return true;
  }
  return err instanceof Error && err.name === "AbortError";
}

/**
 * Streaming Groq Chat Completions adapter backed by undici HTTP/2.
 */
export class GroqLlmAdapter implements LlmAdapter {
  readonly name = "groq" as const;
  readonly model: string;

  readonly #apiKey: string;
  readonly #reasoningEffort: string | undefined;
  readonly #reasoningFormat: "parsed" | "hidden" | undefined;
  readonly #baseUrl: string;
  readonly #dispatcher: Dispatcher;
  readonly #maxTokens: number;
  readonly #temperature: number;
  readonly #promptVersion: string | undefined;
  readonly #logger: GroqStreamLogger | undefined;

  constructor(options: GroqLlmAdapterOptions) {
    this.#apiKey = options.apiKey;
    this.model = options.model;
    this.#reasoningEffort = options.reasoningEffort;
    this.#reasoningFormat = options.reasoningFormat;
    this.#baseUrl = (options.baseUrl ?? DEFAULT_GROQ_BASE_URL).replace(
      /\/$/,
      "",
    );
    this.#dispatcher = options.dispatcher ?? createGroqHttpAgent();
    this.#maxTokens = options.maxTokens ?? 200;
    this.#temperature = options.temperature ?? 0.2;
    this.#promptVersion = options.promptVersion;
    this.#logger = options.logger;
  }

  stream(
    messages: readonly LlmMessage[],
    tools: readonly ToolDefinition[],
    signal: AbortSignal,
  ): AsyncIterable<LlmStreamEvent> & {
    getDiagnostics(): GroqStreamDiagnostics;
  } {
    let diagnostics: GroqStreamDiagnostics = {
      contentChars: 0,
      reasoningChars: 0,
      toolCallCount: 0,
      finishReason: null,
    };

    const run = async function* (
      self: GroqLlmAdapter,
    ): AsyncGenerator<LlmStreamEvent> {
      if (signal.aborted) {
        diagnostics = { ...diagnostics, finishReason: "abort" };
        yield { type: "done", finishReason: "abort" };
        return;
      }

      const body: Record<string, unknown> = {
        model: self.model,
        messages: serializeMessages(messages),
        stream: true,
        stream_options: { include_usage: true },
        temperature: self.#temperature,
        max_tokens: self.#maxTokens,
      };
      if (tools.length > 0) {
        body.tools = serializeTools(tools);
        body.tool_choice = "auto";
      }
      if (self.#reasoningEffort !== undefined) {
        body.reasoning_effort = self.#reasoningEffort;
      }
      if (self.#reasoningFormat !== undefined) {
        body.reasoning_format = self.#reasoningFormat;
      }

      let response: Awaited<ReturnType<typeof undiciFetch>>;
      try {
        response = await undiciFetch(`${self.#baseUrl}/chat/completions`, {
          method: "POST",
          dispatcher: self.#dispatcher,
          signal,
          headers: {
            authorization: `Bearer ${self.#apiKey}`,
            "content-type": "application/json",
            accept: "text/event-stream",
          },
          body: JSON.stringify(body),
        });
      } catch (err) {
        if (isAbortError(err, signal)) {
          diagnostics = { ...diagnostics, finishReason: "abort" };
          yield { type: "done", finishReason: "abort" };
          return;
        }
        throw new AdapterError({
          stage: "llm",
          code: "llm_network_error",
          message: err instanceof Error ? err.message : String(err),
          retryable: true,
          cause: err,
        });
      }

      if (!response.ok) {
        const errText = await response.text().catch(() => "");
        throw mapHttpError(response.status, errText);
      }

      if (!response.body) {
        throw new AdapterError({
          stage: "llm",
          code: "llm_empty_body",
          message: "Groq response body was empty",
          retryable: true,
        });
      }

      const reader = response.body.getReader();
      const sse = new IncrementalSseParser();
      const thinkFilter = new ThinkTagFilter();
      const assembledToolCalls = new Map<number, MutableToolCall>();
      let rawFinishReason: string | null = null;
      let rawContentChars = 0;
      let reasoningChars = 0;
      let promptTokens: number | undefined;
      let completionTokens: number | undefined;
      let queueTimeMs: number | undefined;
      let queueTimeSec: number | undefined;
      let promptTimeSec: number | undefined;
      let completionTimeSec: number | undefined;

      const emitRequestSummary = () => {
        const timings: Record<string, number> = {};
        if (queueTimeSec !== undefined) {
          timings.queue_time = queueTimeSec;
        }
        if (promptTimeSec !== undefined) {
          timings.prompt_time = promptTimeSec;
        }
        if (completionTimeSec !== undefined) {
          timings.completion_time = completionTimeSec;
        }
        self.#logger?.info?.(
          {
            event: "llm_request_summary",
            message_count: messages.length,
            roles: messages.map((m) => m.role),
            message_previews: messages.map((m) => ({
              role: m.role,
              ...(m.content !== null
                ? { content_preview: m.content.slice(0, 80) }
                : {}),
              ...(m.tool_calls !== undefined
                ? { tool_calls: m.tool_calls.map((tc) => tc.name.slice(0, 80)) }
                : {}),
              ...(m.tool_call_id !== undefined
                ? { tool_call_id: m.tool_call_id.slice(0, 80) }
                : {}),
            })),
            tools: tools.map((t) => t.name),
            tool_choice: tools.length > 0 ? "auto" : null,
            prompt_version: self.#promptVersion ?? null,
            model: self.model,
            reasoning_effort: self.#reasoningEffort ?? null,
            groq_timings: Object.keys(timings).length > 0 ? timings : null,
          },
          "llm_request_summary",
        );
      };

      const processEvents = function* (
        events: readonly SseEvent[],
      ): Generator<LlmStreamEvent> {
        for (const evt of events) {
          const trimmed = evt.data.trim();
          if (trimmed === "[DONE]") {
            continue;
          }

          let chunk: RawGroqChunk;
          try {
            chunk = JSON.parse(trimmed) as RawGroqChunk;
          } catch (err) {
            if (evt.event === "error") {
              throw new AdapterError({
                stage: "llm",
                code: "llm_stream_error",
                message: trimmed || "Groq SSE error",
                retryable: true,
              });
            }
            throw new AdapterError({
              stage: "llm",
              code: "llm_malformed_sse",
              message: "Malformed JSON in Groq SSE chunk",
              retryable: true,
              cause: err,
            });
          }

          if (chunk.error !== undefined || evt.event === "error") {
            const errObj =
              typeof chunk.error === "object" && chunk.error !== null
                ? chunk.error
                : undefined;
            const rawCode =
              typeof errObj?.code === "string" ? errObj.code : undefined;
            const msg =
              typeof errObj?.message === "string"
                ? errObj.message
                : typeof chunk.error === "string"
                  ? chunk.error
                  : "Groq stream error";
            throw new AdapterError({
              stage: "llm",
              code:
                rawCode === "tool_use_failed"
                  ? "llm_tool_use_failed"
                  : "llm_stream_error",
              message: msg,
              retryable: true,
            });
          }

          const usageSrc = chunk.usage ?? chunk.x_groq?.usage;
          if (usageSrc !== undefined) {
            if (typeof usageSrc.prompt_tokens === "number") {
              promptTokens = usageSrc.prompt_tokens;
            }
            if (typeof usageSrc.completion_tokens === "number") {
              completionTokens = usageSrc.completion_tokens;
            }
            if (typeof usageSrc.queue_time === "number") {
              queueTimeSec = usageSrc.queue_time;
              queueTimeMs = Math.round(usageSrc.queue_time * 1000);
            }
            if (typeof usageSrc.prompt_time === "number") {
              promptTimeSec = usageSrc.prompt_time;
            }
            if (typeof usageSrc.completion_time === "number") {
              completionTimeSec = usageSrc.completion_time;
            }
          }

          const choice = chunk.choices?.[0];
          if (!choice) {
            continue;
          }
          if (
            choice.finish_reason !== undefined &&
            choice.finish_reason !== null
          ) {
            rawFinishReason = choice.finish_reason;
          }

          const delta = choice.delta;
          if (typeof delta?.reasoning === "string") {
            reasoningChars += delta.reasoning.length;
          }
          if (typeof delta?.reasoning_content === "string") {
            reasoningChars += delta.reasoning_content.length;
          }
          if (typeof delta?.thought === "string") {
            reasoningChars += delta.thought.length;
          }
          if (typeof delta?.thinking === "string") {
            reasoningChars += delta.thinking.length;
          }
          // Ignore reasoning fields (reasoning, reasoning_content, thought, thinking); only emit content.
          if (typeof delta?.content === "string" && delta.content.length > 0) {
            rawContentChars += delta.content.length;
            const visible = thinkFilter.push(delta.content);
            if (visible.length > 0) {
              yield { type: "token", text: visible };
            }
          }

          if (delta?.tool_calls !== undefined) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              let entry = assembledToolCalls.get(idx);
              if (!entry) {
                entry = { index: idx, id: "", name: "", argumentsJson: "" };
                assembledToolCalls.set(idx, entry);
              }
              if (typeof tc.id === "string") {
                entry.id += tc.id;
              }
              if (typeof tc.function?.name === "string") {
                entry.name += tc.function.name;
              }
              if (typeof tc.function?.arguments === "string") {
                entry.argumentsJson += tc.function.arguments;
              }
            }
          }
        }
      };

      try {
        while (true) {
          if (signal.aborted) {
            await reader.cancel().catch(() => {});
            diagnostics = {
              contentChars: rawContentChars,
              reasoningChars,
              toolCallCount: assembledToolCalls.size,
              finishReason: "abort",
            };
            emitRequestSummary();
            yield { type: "done", finishReason: "abort" };
            return;
          }
          const { value, done } = await reader.read();
          if (done) {
            break;
          }
          if (value !== undefined) {
            yield* processEvents(sse.push(value));
          }
        }
        yield* processEvents(sse.flush());
      } catch (err) {
        if (isAbortError(err, signal)) {
          diagnostics = {
            contentChars: rawContentChars,
            reasoningChars,
            toolCallCount: assembledToolCalls.size,
            finishReason: "abort",
          };
          emitRequestSummary();
          yield { type: "done", finishReason: "abort" };
          return;
        }
        if (err instanceof AdapterError) {
          throw err;
        }
        throw new AdapterError({
          stage: "llm",
          code: "llm_stream_error",
          message: err instanceof Error ? err.message : String(err),
          retryable: true,
          cause: err,
        });
      }

      const tailText = thinkFilter.flush();
      if (tailText.length > 0) {
        yield { type: "token", text: tailText };
      }

      if (thinkFilter.strippedChars > 0) {
        self.#logger?.warn(
          {
            event: "think_leak",
            model: self.model,
            strippedChars: thinkFilter.strippedChars,
          },
          "think_leak",
        );
      }

      const sortedCalls = Array.from(assembledToolCalls.values()).sort(
        (a, b) => a.index - b.index,
      );
      for (const tc of sortedCalls) {
        yield {
          type: "tool_call",
          id: tc.id || `call_${tc.index}`,
          name: tc.name,
          argumentsJson: tc.argumentsJson || "{}",
        };
      }

      const finishReason = mapFinishReason(rawFinishReason, sortedCalls.length > 0);
      diagnostics = {
        contentChars: rawContentChars,
        reasoningChars,
        toolCallCount: sortedCalls.length,
        finishReason: rawFinishReason ?? finishReason,
      };
      emitRequestSummary();

      yield {
        type: "done",
        finishReason,
        ...(promptTokens !== undefined && completionTokens !== undefined
          ? {
              usage: {
                promptTokens,
                completionTokens,
                ...(queueTimeMs !== undefined ? { queueTimeMs } : {}),
              },
            }
          : {}),
      };
    };

    const generator = run(this);
    return {
      [Symbol.asyncIterator]: () => generator,
      getDiagnostics: () => diagnostics,
    };
  }
}
