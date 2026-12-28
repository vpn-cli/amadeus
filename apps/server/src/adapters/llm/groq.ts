import { subscribe } from "node:diagnostics_channel";
import { Agent, fetch as undiciFetch, type Dispatcher } from "undici";
import {
  AdapterError,
  type LlmAdapter,
  type LlmMessage,
  type LlmStreamEvent,
  type ToolDefinition,
} from "../types.js";
import { llmRateLimitKey, type LlmRateLimitRegistry } from "./rate-limits.js";

const DEFAULT_GROQ_BASE_URL = "https://api.groq.com/openai/v1";

type NegotiatedAlpn = "h2" | "http/1.1";

interface RawSocketTiming {
  readonly t0: number;
  lookupAt: number | null;
  connectAt: number | null;
}

interface ConnectedSocketRecord {
  isNewPending: boolean;
  readonly alpn: NegotiatedAlpn;
  readonly dnsMs: number | null;
  readonly tcpMs: number | null;
  readonly tlsMs: number | null;
}

interface RequestTimingTracker {
  dispatchAt: number;
  headersAt: number | null;
  firstEventAt: number | null;
  adapterFirstEmitAt: number | null;
  consumerFirstEmitAt: number | null;
  connection: "new" | "reused" | null;
  alpn: NegotiatedAlpn | null;
  dnsMs: number | null;
  tcpMs: number | null;
  tlsMs: number | null;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function resolveAlpn(
  socket: object | undefined,
  connectParams?: { readonly version?: unknown },
  rawHeaders?: unknown,
): NegotiatedAlpn | null {
  const sock = socket as
    | { readonly alpnProtocol?: unknown }
    | undefined;
  if (sock?.alpnProtocol === "h2") {
    return "h2";
  }
  if (sock?.alpnProtocol === "http/1.1") {
    return "http/1.1";
  }
  if (connectParams?.version === "h2") {
    return "h2";
  }
  if (connectParams?.version === "h1") {
    return "http/1.1";
  }
  if (
    typeof rawHeaders === "string" &&
    (rawHeaders.startsWith(":method:") || rawHeaders.startsWith(":path:"))
  ) {
    return "h2";
  }
  if (socket !== undefined) {
    return "http/1.1";
  }
  return null;
}

const rawSocketTimingMap = new WeakMap<object, RawSocketTiming>();
const connectedSocketMap = new WeakMap<object, ConnectedSocketRecord>();
const requestTrackerMap = new WeakMap<object, RequestTimingTracker>();
let activeRequestTracker: RequestTimingTracker | null = null;
let diagnosticsSubscribed = false;

function ensureDiagnosticsSubscribed(): void {
  if (diagnosticsSubscribed) {
    return;
  }
  diagnosticsSubscribed = true;

  subscribe("net.client.socket", (message) => {
    const msg = message as { readonly socket?: unknown };
    if (!msg.socket || typeof msg.socket !== "object") {
      return;
    }
    const sockObj = msg.socket;
    const timing: RawSocketTiming = {
      t0: performance.now(),
      lookupAt: null,
      connectAt: null,
    };
    rawSocketTimingMap.set(sockObj, timing);
    const emitter = sockObj as {
      once?: (event: string, listener: () => void) => void;
    };
    emitter.once?.("lookup", () => {
      if (timing.lookupAt === null) {
        timing.lookupAt = performance.now();
      }
    });
    emitter.once?.("connect", () => {
      if (timing.connectAt === null) {
        timing.connectAt = performance.now();
      }
    });
  });

  subscribe("undici:client:connected", (message) => {
    const msg = message as {
      readonly socket?: unknown;
      readonly connectParams?: {
        readonly version?: unknown;
        readonly protocol?: unknown;
      };
    };
    if (!msg.socket || typeof msg.socket !== "object") {
      return;
    }
    const connectedAt = performance.now();
    const raw = rawSocketTimingMap.get(msg.socket);
    const sockObj = msg.socket as { readonly encrypted?: unknown };
    const isTls =
      msg.connectParams?.protocol === "https:" || sockObj.encrypted === true;

    let dnsMs: number | null = null;
    let tcpMs: number | null = null;
    let tlsMs: number | null = null;
    if (raw) {
      dnsMs =
        raw.lookupAt !== null
          ? round1(Math.max(0, raw.lookupAt - raw.t0))
          : null;
      tcpMs =
        raw.connectAt !== null
          ? round1(Math.max(0, raw.connectAt - (raw.lookupAt ?? raw.t0)))
          : null;
      tlsMs = isTls
        ? round1(Math.max(0, connectedAt - (raw.connectAt ?? raw.t0)))
        : null;
    }

    const alpn =
      resolveAlpn(msg.socket, msg.connectParams) ?? "http/1.1";
    connectedSocketMap.set(msg.socket, {
      isNewPending: true,
      alpn,
      dnsMs,
      tcpMs,
      tlsMs,
    });
  });

  subscribe("undici:request:create", (message) => {
    const msg = message as { readonly request?: unknown };
    if (
      activeRequestTracker !== null &&
      msg.request !== undefined &&
      msg.request !== null &&
      typeof msg.request === "object"
    ) {
      requestTrackerMap.set(msg.request, activeRequestTracker);
    }
  });

  subscribe("undici:client:sendHeaders", (message) => {
    const msg = message as {
      readonly request?: unknown;
      readonly headers?: unknown;
      readonly socket?: unknown;
    };
    const tracker =
      (msg.request !== undefined &&
      msg.request !== null &&
      typeof msg.request === "object"
        ? requestTrackerMap.get(msg.request)
        : undefined) ?? activeRequestTracker;
    if (!tracker) {
      return;
    }
    if (msg.socket !== undefined && msg.socket !== null && typeof msg.socket === "object") {
      const sockRec = connectedSocketMap.get(msg.socket);
      if (sockRec && sockRec.isNewPending) {
        sockRec.isNewPending = false;
        tracker.connection = "new";
        tracker.dnsMs = sockRec.dnsMs;
        tracker.tcpMs = sockRec.tcpMs;
        tracker.tlsMs = sockRec.tlsMs;
      } else {
        tracker.connection = "reused";
        tracker.dnsMs = null;
        tracker.tcpMs = null;
        tracker.tlsMs = null;
      }
      tracker.alpn =
        sockRec?.alpn ?? resolveAlpn(msg.socket, undefined, msg.headers);
    }
  });

  subscribe("undici:request:headers", (message) => {
    const msg = message as { readonly request?: unknown };
    const tracker =
      (msg.request !== undefined &&
      msg.request !== null &&
      typeof msg.request === "object"
        ? requestTrackerMap.get(msg.request)
        : undefined) ?? activeRequestTracker;
    if (tracker && tracker.headersAt === null) {
      tracker.headersAt = performance.now();
    }
  });
}

function createRequestTracker(): RequestTimingTracker {
  return {
    dispatchAt: performance.now(),
    headersAt: null,
    firstEventAt: null,
    adapterFirstEmitAt: null,
    consumerFirstEmitAt: null,
    connection: null,
    alpn: null,
    dnsMs: null,
    tcpMs: null,
    tlsMs: null,
  };
}

function createTrackedDispatcher(
  base: Dispatcher,
  tracker: RequestTimingTracker,
): Dispatcher {
  return new Proxy(base, {
    get(target, prop) {
      if (prop === "dispatch") {
        return (
          options: Dispatcher.DispatchOptions,
          handler: Dispatcher.DispatchHandler,
        ): boolean => {
          tracker.dispatchAt = performance.now();
          if (options && typeof options === "object") {
            requestTrackerMap.set(options, tracker);
          }
          const wrappedHandler = new Proxy(handler, {
            get(hTarget, hProp) {
              if (hProp === "onResponseStart") {
                return (
                  controller: Dispatcher.DispatchController,
                  statusCode: number,
                  headers: Parameters<
                    NonNullable<Dispatcher.DispatchHandler["onResponseStart"]>
                  >[2],
                  statusText?: string,
                ): void => {
                  if (tracker.headersAt === null) {
                    tracker.headersAt = performance.now();
                  }
                  hTarget.onResponseStart?.(
                    controller,
                    statusCode,
                    headers,
                    statusText,
                  );
                };
              }
              const hVal = Reflect.get(hTarget, hProp, hTarget);
              return typeof hVal === "function" ? hVal.bind(hTarget) : hVal;
            },
          });

          const prev = activeRequestTracker;
          activeRequestTracker = tracker;
          try {
            return target.dispatch(options, wrappedHandler);
          } finally {
            activeRequestTracker = prev;
          }
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export type LlmRequestPurpose = "initial" | "follow_up" | "retry" | "failover";

export interface GroqStreamRequestMeta {
  readonly turnId?: number;
  readonly reqGen?: number;
  readonly purpose?: LlmRequestPurpose;
  readonly toolChoice?: "auto" | "required";
}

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
  /** The provider name in logs and in the rate-limit key. Default "groq". */
  readonly name?: string;
  /**
   * The name of the environment variable of apiKey, for example GROQ_API_KEY_2.
   * Never the key value. When it is set, each log of a request, a prewarm, a
   * rate-limit record and a skip gives it as keyAlias, and the rate-limit key has
   * it, so each key of a model has its own limit state. Not set: as before.
   */
  readonly keyAlias?: string;
  /**
   * Process-wide rate-limit memory. When it is set, a model at its limit is skipped
   * with no request. With no registry, each stream sends its request as before.
   */
  readonly rateLimits?: LlmRateLimitRegistry;
}

interface SseEvent {
  readonly event?: string;
  readonly data: string;
}

export const GROQ_HTTP_AGENT_OPTIONS = {
  allowH2: true,
  keepAliveTimeout: 60_000,
  keepAliveMaxTimeout: 600_000,
  connect: { timeout: 5_000 },
} as const;

/**
 * Creates a shared HTTP/2 connection pool (`allowH2: true`) for Groq calls.
 */
export function createGroqHttpAgent(): Agent {
  return new Agent(GROQ_HTTP_AGENT_OPTIONS);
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

const THINK_OPEN = "<think>";
const THINK_CLOSE = "</think>";

/**
 * Strips `<think>...</think>` inline reasoning blocks across streamed token deltas.
 *
 * G26 (stray close tag): a `</think>` with no open tag before it is removed. If visible text was
 * sent before it, the text after it is held. A held text that repeats the sent text is dropped;
 * a different held text is sent unchanged. Text sent before the stray tag cannot be taken back.
 */
class ThinkTagFilter {
  #inThink = false;
  #carry = "";
  #strippedChars = 0;
  /** All visible text sent so far (G26 compares the text after a stray tag with it). */
  #sent = "";
  /** G26: true while the text after a stray tag can still be a repeat of the sent text. */
  #holding = false;
  #held = "";
  /** G26: the sent text at the stray tag, with no white space at its start and end. */
  #first = "";

  get strippedChars(): number {
    return this.#strippedChars;
  }

  push(chunk: string): string {
    let text = this.#carry + chunk;
    this.#carry = "";
    let out = "";

    while (text.length > 0) {
      if (this.#inThink) {
        const closeIdx = text.indexOf(THINK_CLOSE);
        if (closeIdx === -1) {
          const keep = Math.min(text.length, THINK_CLOSE.length - 1);
          this.#strippedChars += text.length - keep;
          this.#carry = text.slice(text.length - keep);
          return out;
        }
        this.#strippedChars += closeIdx + THINK_CLOSE.length;
        text = text.slice(closeIdx + THINK_CLOSE.length);
        this.#inThink = false;
        continue;
      }

      const openIdx = text.indexOf(THINK_OPEN);
      const strayIdx = text.indexOf(THINK_CLOSE);
      if (openIdx === -1 && strayIdx === -1) {
        const lastLt = text.lastIndexOf("<");
        const tail = text.slice(lastLt);
        if (lastLt !== -1 && (THINK_OPEN.startsWith(tail) || THINK_CLOSE.startsWith(tail))) {
          out += this.#emit(text.slice(0, lastLt));
          this.#carry = tail;
        } else {
          out += this.#emit(text);
        }
        return out;
      }

      if (strayIdx !== -1 && (openIdx === -1 || strayIdx < openIdx)) {
        // G26: a close tag outside a think block is a stray tag.
        out += this.#emit(text.slice(0, strayIdx));
        this.#strippedChars += THINK_CLOSE.length;
        text = text.slice(strayIdx + THINK_CLOSE.length);
        this.#startHold();
        continue;
      }

      out += this.#emit(text.slice(0, openIdx));
      this.#strippedChars += THINK_OPEN.length;
      text = text.slice(openIdx + THINK_OPEN.length);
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
    const rest = this.#emit(this.#carry);
    this.#carry = "";
    if (this.#holding) {
      // G26 (4): a held text that is only a shorter start of the first text is dropped.
      this.#strippedChars += this.#held.length;
      this.#held = "";
      this.#holding = false;
    }
    return rest;
  }

  /** G26 (2) and (3): hold the later text only if visible text was sent before the stray tag. */
  #startHold(): void {
    if (this.#holding) {
      return;
    }
    const first = this.#sent.trim();
    if (first.length > 0) {
      this.#holding = true;
      this.#held = "";
      this.#first = first;
    }
  }

  /** Returns the part of the visible text `visible` to send now. */
  #emit(visible: string): string {
    if (!this.#holding) {
      this.#sent += visible;
      return visible;
    }
    const heldText = this.#held + visible;
    const trimmed = heldText.trimStart();
    if (trimmed.length < this.#first.length && this.#first.startsWith(trimmed)) {
      // G26 (3a): the held text can still become a repeat of the first text.
      this.#held = heldText;
      return "";
    }
    this.#holding = false;
    this.#held = "";
    let out = heldText;
    if (trimmed.startsWith(this.#first)) {
      // G26 (3b): drop the repeated part and the white space before it.
      out = trimmed.slice(this.#first.length);
      this.#strippedChars += heldText.length - out.length;
    }
    // G26 (3c): else a different text is sent unchanged.
    this.#sent += out;
    return out;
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

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  return err instanceof Error && err.name === "AbortError";
}

/** The authorization header of a request, or no header if the API key is empty. */
function authorizationHeader(apiKey: string): Record<string, string> {
  return apiKey === "" ? {} : { authorization: `Bearer ${apiKey}` };
}

/**
 * Streaming OpenAI-compatible Chat Completions adapter backed by undici HTTP/2.
 * The default endpoint is Groq; baseUrl and name select a different endpoint.
 */
export class GroqLlmAdapter implements LlmAdapter {
  readonly name: string;
  readonly model: string;
  /** The endpoint, with no trailing "/". */
  readonly baseUrl: string;
  readonly rateLimits: LlmRateLimitRegistry | undefined;
  /** The name of the variable of the API key (never the value), or undefined. */
  readonly keyAlias: string | undefined;
  /** The key of this model (and of its key alias, if set) in the rate-limit registry. */
  readonly rateLimitKey: string;

  readonly #apiKey: string;
  /** The keyAlias field of each log: empty when no key alias is set, so the logs stay as before. */
  readonly #keyAliasLog: { readonly keyAlias?: string };
  readonly #reasoningEffort: string | undefined;
  readonly #reasoningFormat: "parsed" | "hidden" | undefined;
  readonly #dispatcher: Dispatcher;
  readonly #maxTokens: number;
  readonly #temperature: number;
  readonly #promptVersion: string | undefined;
  readonly #logger: GroqStreamLogger | undefined;

  constructor(options: GroqLlmAdapterOptions) {
    this.#apiKey = options.apiKey;
    this.name = options.name ?? "groq";
    this.model = options.model;
    this.#reasoningEffort = options.reasoningEffort;
    this.#reasoningFormat = options.reasoningFormat;
    this.baseUrl = (options.baseUrl ?? DEFAULT_GROQ_BASE_URL).replace(
      /\/$/,
      "",
    );
    this.rateLimits = options.rateLimits;
    this.keyAlias = options.keyAlias;
    this.#keyAliasLog =
      options.keyAlias !== undefined ? { keyAlias: options.keyAlias } : {};
    this.rateLimitKey = llmRateLimitKey(
      this.name,
      this.baseUrl,
      this.model,
      this.keyAlias,
    );
    this.#dispatcher = options.dispatcher ?? createGroqHttpAgent();
    this.#maxTokens = options.maxTokens ?? 512;
    this.#temperature = options.temperature ?? 0.2;
    this.#promptVersion = options.promptVersion;
    this.#logger = options.logger;
  }

  async prewarm(signal?: AbortSignal): Promise<void> {
    ensureDiagnosticsSubscribed();
    const tracker = createRequestTracker();
    const trackedDispatcher = createTrackedDispatcher(
      this.#dispatcher,
      tracker,
    );
    const t0 = performance.now();
    tracker.dispatchAt = t0;
    let status: number | null = null;
    let aborted = signal?.aborted === true;

    try {
      const response = await undiciFetch(`${this.baseUrl}/models`, {
        method: "GET",
        dispatcher: trackedDispatcher,
        ...(signal !== undefined ? { signal } : {}),
        headers: {
          ...authorizationHeader(this.#apiKey),
          accept: "application/json",
        },
      });
      status = response.status;
      if (!response.ok) {
        const errText = await response.text().catch(() => "");
        throw mapHttpError(response.status, errText);
      }
      await response.arrayBuffer().catch(() => {});
    } catch (err) {
      if (isAbortError(err, signal)) {
        aborted = true;
        return;
      }
      if (err instanceof AdapterError) {
        throw err;
      }
      throw new AdapterError({
        stage: "llm",
        code: "llm_network_error",
        message: err instanceof Error ? err.message : String(err),
        retryable: true,
        cause: err,
      });
    } finally {
      if (!aborted) {
        const durationMs = round1(Math.max(0, performance.now() - t0));
        this.#logger?.info?.(
          {
            event: "llm_prewarm",
            ...this.#keyAliasLog,
            connection: tracker.connection,
            alpn: tracker.alpn,
            duration_ms: durationMs,
            status,
          },
          "llm_prewarm",
        );
      }
    }
  }

  stream(
    messages: readonly LlmMessage[],
    tools: readonly ToolDefinition[],
    signal: AbortSignal,
    meta?: GroqStreamRequestMeta,
  ): AsyncIterable<LlmStreamEvent> & {
    getDiagnostics(): GroqStreamDiagnostics;
    markConsumerEmit(): void;
  } {
    ensureDiagnosticsSubscribed();
    let diagnostics: GroqStreamDiagnostics = {
      contentChars: 0,
      reasoningChars: 0,
      toolCallCount: 0,
      finishReason: null,
    };
    const tracker = createRequestTracker();

    const run = async function* (
      self: GroqLlmAdapter,
    ): AsyncGenerator<LlmStreamEvent> {
      if (signal.aborted) {
        diagnostics = { ...diagnostics, finishReason: "abort" };
        yield { type: "done", finishReason: "abort" };
        return;
      }

      // A model at its limit is skipped with no request, no wait and no timer.
      const rateLimits = self.rateLimits;
      if (rateLimits !== undefined) {
        const waitMs = rateLimits.waitMs(self.rateLimitKey);
        if (waitMs > 0) {
          self.#logger?.warn(
            {
              event: "llm_rate_limit_skip",
              provider: self.name,
              model: self.model,
              ...self.#keyAliasLog,
              waitMs,
            },
            "llm_rate_limit_skip",
          );
          // The error message has no key alias: the last error of a turn goes to the client.
          throw new AdapterError({
            stage: "llm",
            code: "llm_rate_limit",
            message: `rate_limit_skip: ${self.model} waits ${waitMs} ms`,
            retryable: true,
          });
        }
      }

      const body: Record<string, unknown> = {
        model: self.model,
        messages: serializeMessages(messages),
        stream: true,
        stream_options: { include_usage: true },
        temperature: self.#temperature,
        max_tokens: self.#maxTokens,
      };
      const resolvedToolChoice =
        tools.length > 0 ? (meta?.toolChoice ?? "auto") : null;
      if (tools.length > 0) {
        body.tools = serializeTools(tools);
        body.tool_choice = resolvedToolChoice;
      }
      if (self.#reasoningEffort !== undefined) {
        body.reasoning_effort = self.#reasoningEffort;
      }
      if (self.#reasoningFormat !== undefined) {
        body.reasoning_format = self.#reasoningFormat;
      }

      let response: Awaited<ReturnType<typeof undiciFetch>>;
      const trackedDispatcher = createTrackedDispatcher(
        self.#dispatcher,
        tracker,
      );
      tracker.dispatchAt = performance.now();
      try {
        response = await undiciFetch(`${self.baseUrl}/chat/completions`, {
          method: "POST",
          dispatcher: trackedDispatcher,
          signal,
          headers: {
            ...authorizationHeader(self.#apiKey),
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
      if (tracker.headersAt === null) {
        tracker.headersAt = performance.now();
      }

      if (rateLimits !== undefined) {
        if (response.status === 429) {
          const waitMs = rateLimits.noteRateLimited(self.rateLimitKey, response.headers);
          self.#logger?.info?.(
            {
              event: "llm_rate_limit_noted",
              provider: self.name,
              model: self.model,
              ...self.#keyAliasLog,
              waitMs,
              status: 429,
            },
            "llm_rate_limit_noted",
          );
        } else if (response.ok) {
          const waitMs = rateLimits.noteResponse(self.rateLimitKey, response.headers);
          if (waitMs > 0) {
            self.#logger?.info?.(
              {
                event: "llm_rate_limit_noted",
                provider: self.name,
                model: self.model,
                ...self.#keyAliasLog,
                waitMs,
                status: response.status,
              },
              "llm_rate_limit_noted",
            );
          }
        }
      }

      if (!response.ok) {
        const errText = await response.text().catch(() => "");
        if (signal.aborted) {
          diagnostics = { ...diagnostics, finishReason: "abort" };
          yield { type: "done", finishReason: "abort" };
          return;
        }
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
      const onAbort = (): void => {
        void reader.cancel().catch(() => {});
      };
      signal.addEventListener("abort", onAbort, { once: true });
      const sse = new IncrementalSseParser();
      const thinkFilter = new ThinkTagFilter();
      const assembledToolCalls = new Map<number, MutableToolCall>();
      let rawFinishReason: string | null = null;
      let rawContentChars = 0;
      let emittedVisibleContent = false;
      let reasoningChars = 0;
      let promptTokens: number | undefined;
      let completionTokens: number | undefined;
      let queueTimeMs: number | undefined;
      let queueTimeSec: number | undefined;
      let promptTimeSec: number | undefined;
      let completionTimeSec: number | undefined;

      let summaryEmitted = false;
      const emitRequestSummary = () => {
        if (summaryEmitted) {
          return;
        }
        summaryEmitted = true;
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
        const firstEmitAt =
          tracker.consumerFirstEmitAt ?? tracker.adapterFirstEmitAt;
        const tDispatchToHeadersMs =
          tracker.headersAt !== null
            ? round1(Math.max(0, tracker.headersAt - tracker.dispatchAt))
            : null;
        const tHeadersToFirstEventMs =
          tracker.headersAt !== null && tracker.firstEventAt !== null
            ? round1(Math.max(0, tracker.firstEventAt - tracker.headersAt))
            : null;
        const tFirstEventToFirstEmitMs =
          tracker.firstEventAt !== null && firstEmitAt !== null
            ? round1(Math.max(0, firstEmitAt - tracker.firstEventAt))
            : null;
        self.#logger?.info?.(
          {
            event: "llm_request_summary",
            turnId: meta?.turnId ?? null,
            reqGen: meta?.reqGen ?? null,
            purpose: meta?.purpose ?? null,
            reasoning_chars: reasoningChars,
            content_chars: rawContentChars,
            // The value of the provider. null: the stream ended with no finish reason.
            finish_reason: rawFinishReason,
            completion_tokens: completionTokens ?? null,
            completion_time: completionTimeSec ?? null,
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
            tool_choice: resolvedToolChoice,
            prompt_version: self.#promptVersion ?? null,
            model: self.model,
            ...self.#keyAliasLog,
            reasoning_effort: self.#reasoningEffort ?? null,
            groq_timings: Object.keys(timings).length > 0 ? timings : null,
            connection: tracker.connection,
            alpn: tracker.alpn,
            t_dispatch_to_headers_ms: tDispatchToHeadersMs,
            t_headers_to_first_event_ms: tHeadersToFirstEventMs,
            t_first_event_to_first_emit_ms: tFirstEventToFirstEmitMs,
            dns_ms: tracker.dnsMs,
            tcp_ms: tracker.tcpMs,
            tls_ms: tracker.tlsMs,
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
          if (tracker.firstEventAt === null) {
            tracker.firstEventAt = performance.now();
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
              if (tracker.adapterFirstEmitAt === null) {
                tracker.adapterFirstEmitAt = performance.now();
              }
              emittedVisibleContent = true;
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
              yield { type: "done", finishReason: "abort" };
              return;
            }
            const { value, done } = await reader.read();
            if (signal.aborted) {
              await reader.cancel().catch(() => {});
              diagnostics = {
                contentChars: rawContentChars,
                reasoningChars,
                toolCallCount: assembledToolCalls.size,
                finishReason: "abort",
              };
              yield { type: "done", finishReason: "abort" };
              return;
            }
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
          if (tracker.adapterFirstEmitAt === null) {
            tracker.adapterFirstEmitAt = performance.now();
          }
          emittedVisibleContent = true;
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
          if (tracker.adapterFirstEmitAt === null) {
            tracker.adapterFirstEmitAt = performance.now();
          }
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

        if (
          finishReason === "length" &&
          !emittedVisibleContent &&
          sortedCalls.length === 0
        ) {
          throw new AdapterError({
            stage: "llm",
            code: "length_no_output",
            message: "Groq stream hit max_tokens with no content or tool call",
            retryable: true,
          });
        }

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
      } finally {
        signal.removeEventListener("abort", onAbort);
        if (!signal.aborted && diagnostics.finishReason !== "abort") {
          emitRequestSummary();
        }
      }
    };

    const generator = run(this);
    return {
      [Symbol.asyncIterator]: () => generator,
      getDiagnostics: () => diagnostics,
      markConsumerEmit: () => {
        if (tracker.consumerFirstEmitAt === null) {
          tracker.consumerFirstEmitAt = performance.now();
        }
      },
    };
  }
}

/** The request limit of one model and the requests that stay in its current window. */
export interface GroqRequestLimits {
  readonly limitRequests: number;
  readonly remainingRequests: number;
}

/** The part of a fetch response that readGroqRequestLimits uses. */
export interface GroqHttpResponse {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}

/** The fetch that readGroqRequestLimits calls. Tests give a mocked fetch. */
export type GroqFetch = (
  url: string,
  init: {
    readonly method: "POST";
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
    readonly signal?: AbortSignal;
    readonly dispatcher?: Dispatcher;
  },
) => Promise<GroqHttpResponse>;

export interface ReadGroqRequestLimitsOptions {
  readonly apiKey: string;
  readonly model: string;
  readonly signal?: AbortSignal;
  readonly baseUrl?: string;
  readonly dispatcher?: Dispatcher;
  readonly fetchImpl?: GroqFetch;
}

const GROQ_LIMIT_REQUESTS_HEADER = "x-ratelimit-limit-requests";
const GROQ_REMAINING_REQUESTS_HEADER = "x-ratelimit-remaining-requests";
const GROQ_REQUEST_LIMITS_PROMPT = "Reply with OK.";
const GROQ_REQUEST_LIMITS_MAX_TOKENS = 8;

function parseRequestCount(value: string | null): number | null {
  const trimmed = value?.trim() ?? "";
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const count = Number(trimmed);
  return Number.isSafeInteger(count) ? count : null;
}

/**
 * Reads the request limit and the remaining requests of one model from the
 * rate-limit headers of a Groq chat completions response. Gives null if a
 * header is absent or is not a non-negative safe integer.
 */
export function parseGroqRequestLimits(headers: {
  get(name: string): string | null;
}): GroqRequestLimits | null {
  const limitRequests = parseRequestCount(headers.get(GROQ_LIMIT_REQUESTS_HEADER));
  const remainingRequests = parseRequestCount(
    headers.get(GROQ_REMAINING_REQUESTS_HEADER),
  );
  if (limitRequests === null || remainingRequests === null) {
    return null;
  }
  return { limitRequests, remainingRequests };
}

const defaultGroqFetch: GroqFetch = (url, init) => undiciFetch(url, init);

/**
 * Sends exactly 1 short chat completions request (no retry) and reads the
 * request limits of the model from the rate-limit headers of the response.
 * Groq sends these headers only on POST /chat/completions. The remaining
 * value already counts this request.
 */
export async function readGroqRequestLimits(
  options: ReadGroqRequestLimitsOptions,
): Promise<GroqRequestLimits> {
  const { apiKey, model, signal, dispatcher } = options;
  signal?.throwIfAborted();
  const baseUrl = (options.baseUrl ?? DEFAULT_GROQ_BASE_URL).replace(/\/$/, "");
  const fetchImpl = options.fetchImpl ?? defaultGroqFetch;

  let status: number;
  let headers: GroqHttpResponse["headers"];
  let bodyText: string;
  try {
    const response = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: GROQ_REQUEST_LIMITS_PROMPT }],
        max_completion_tokens: GROQ_REQUEST_LIMITS_MAX_TOKENS,
        stream: false,
      }),
      ...(signal !== undefined ? { signal } : {}),
      ...(dispatcher !== undefined ? { dispatcher } : {}),
    });
    status = response.status;
    headers = response.headers;
    bodyText = await response.text();
  } catch (err) {
    if (isAbortError(err, signal)) {
      throw err;
    }
    throw new AdapterError({
      stage: "llm",
      code: "llm_network_error",
      message: err instanceof Error ? err.message : String(err),
      retryable: true,
      cause: err,
    });
  }

  if (status < 200 || status > 299) {
    throw mapHttpError(status, bodyText);
  }
  const limits = parseGroqRequestLimits(headers);
  if (limits === null) {
    throw new AdapterError({
      stage: "llm",
      code: "llm_error",
      message: `Groq gave no valid request-limit headers for the model ${model}.`,
      retryable: false,
      statusCode: status,
    });
  }
  return limits;
}
