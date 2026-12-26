import { createServer, type IncomingMessage } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { Agent } from "undici";
import { AdapterError, type LlmStreamEvent } from "../types.js";
import { GroqLlmAdapter, type GroqStreamLogger } from "./groq.js";
import { LlmRateLimitRegistry, llmRateLimitKey } from "./rate-limits.js";

const API_KEY = "test-rate-limit-secret-key";
const MODEL = "qwen/qwen3.8-27b";

interface RecordedRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: IncomingMessage["headers"];
  readonly body: Record<string, unknown>;
}

interface MockReply {
  readonly status: number;
  readonly headers?: Record<string, string>;
  /** Content texts of an SSE reply. With no sse, the reply is the JSON of body. */
  readonly sse?: readonly string[];
  readonly body?: unknown;
}

interface MockServer {
  readonly baseUrl: string;
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}

const RATE_LIMIT_429: MockReply = {
  status: 429,
  headers: { "retry-after": "7" },
  body: { error: { message: "Rate limit reached", code: "rate_limit_exceeded" } },
};

const OK_SSE: MockReply = { status: 200, sse: ["ok"] };

/** A local mock of the OpenAI-compatible API. reply(n) gives the reply of the n-th request (1-based). */
async function startMock(reply: (n: number) => MockReply): Promise<MockServer> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      const r = reply(requests.filter((x) => x.method === "POST").length);
      if (r.sse !== undefined) {
        res.writeHead(r.status, { "content-type": "text/event-stream", ...(r.headers ?? {}) });
        for (const text of r.sse) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(r.status, { "content-type": "application/json", ...(r.headers ?? {}) });
      res.end(JSON.stringify(r.body ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected numeric listen port");
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/openai/v1`,
    requests,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface LogRecord {
  readonly level: "warn" | "info";
  readonly obj: Record<string, unknown>;
  readonly msg: string;
}

function createLogger(): { readonly logger: GroqStreamLogger; readonly records: LogRecord[] } {
  const records: LogRecord[] = [];
  const logger: GroqStreamLogger = {
    warn: (obj, msg) => {
      records.push({ level: "warn", obj, msg });
    },
    info: (obj, msg) => {
      records.push({ level: "info", obj, msg });
    },
  };
  return { logger, records };
}

interface StreamResult {
  readonly events: LlmStreamEvent[];
  readonly error: unknown;
}

async function collect(
  adapter: GroqLlmAdapter,
  signal: AbortSignal = new AbortController().signal,
): Promise<StreamResult> {
  const events: LlmStreamEvent[] = [];
  let error: unknown = null;
  try {
    for await (const ev of adapter.stream([{ role: "user", content: "Hi" }], [], signal)) {
      events.push(ev);
    }
  } catch (err) {
    error = err;
  }
  return { events, error };
}

function tokensOf(events: readonly LlmStreamEvent[]): string {
  return events
    .map((e) => (e.type === "token" ? e.text : ""))
    .join("");
}

describe("GroqLlmAdapter rate-limit memory", () => {
  const servers: MockServer[] = [];
  const agents: Agent[] = [];

  afterEach(async () => {
    for (const a of agents.splice(0)) {
      await a.close();
    }
    for (const s of servers.splice(0)) {
      await s.close();
    }
  });

  async function setup(
    reply: (n: number) => MockReply,
    startMs: number,
    withRegistry = true,
  ): Promise<{
    readonly srv: MockServer;
    readonly clock: { nowMs: number };
    readonly registry: LlmRateLimitRegistry;
    readonly adapter: GroqLlmAdapter;
    readonly records: LogRecord[];
  }> {
    const srv = await startMock(reply);
    servers.push(srv);
    const dispatcher = new Agent({ allowH2: false });
    agents.push(dispatcher);
    const clock = { nowMs: startMs };
    const registry = new LlmRateLimitRegistry({ now: () => clock.nowMs });
    const { logger, records } = createLogger();
    const adapter = new GroqLlmAdapter({
      apiKey: API_KEY,
      model: MODEL,
      reasoningEffort: "low",
      reasoningFormat: "parsed",
      baseUrl: srv.baseUrl,
      dispatcher,
      logger,
      ...(withRegistry ? { rateLimits: registry } : {}),
    });
    return { srv, clock, registry, adapter, records };
  }

  it("after a 429 with retry-after 7, the next stream throws llm_rate_limit at once and sends no request", async () => {
    const { srv, registry, adapter, records } = await setup(() => RATE_LIMIT_429, 1_000);

    const first = await collect(adapter);
    expect(first.error).toBeInstanceOf(AdapterError);
    expect(first.error).toMatchObject({
      stage: "llm",
      code: "llm_rate_limit",
      retryable: true,
      statusCode: 429,
    });
    expect(srv.requests).toHaveLength(1);
    expect(registry.waitMs(adapter.rateLimitKey)).toBe(7_000);

    const second = await collect(adapter);
    expect(second.error).toBeInstanceOf(AdapterError);
    const err = second.error as AdapterError;
    expect(err.name).toBe("AdapterError");
    expect(err.stage).toBe("llm");
    expect(err.code).toBe("llm_rate_limit");
    expect(err.retryable).toBe(true);
    expect(err.statusCode).toBeUndefined();
    expect(err.message.startsWith("rate_limit_skip:")).toBe(true);
    expect(second.events).toEqual([]);
    expect(srv.requests).toHaveLength(1);
    expect(registry.waitMs(adapter.rateLimitKey)).toBe(7_000);

    const noted = records.filter((r) => r.msg === "llm_rate_limit_noted");
    expect(noted).toHaveLength(1);
    expect(noted[0]!.level).toBe("info");
    expect(noted[0]!.obj).toEqual({
      event: "llm_rate_limit_noted",
      provider: "groq",
      model: MODEL,
      waitMs: 7_000,
      status: 429,
    });
  });

  it("logs the skip as a warn with the model and the time left, and no log holds the key", async () => {
    const { adapter, records } = await setup(() => RATE_LIMIT_429, 1_000);
    await collect(adapter);
    await collect(adapter);

    const skips = records.filter((r) => r.msg === "llm_rate_limit_skip");
    expect(skips).toHaveLength(1);
    expect(skips[0]!.level).toBe("warn");
    expect(skips[0]!.obj).toEqual({
      event: "llm_rate_limit_skip",
      provider: "groq",
      model: MODEL,
      waitMs: 7_000,
    });
    expect(JSON.stringify(records)).not.toContain(API_KEY);
  });

  it("a 200 stream with x-ratelimit-remaining-requests 0 gives its tokens, then the model waits for reset-requests", async () => {
    const { srv, registry, adapter } = await setup(
      (n) =>
        n === 1
          ? {
              status: 200,
              headers: {
                "x-ratelimit-remaining-requests": "0",
                "x-ratelimit-reset-requests": "2m59.56s",
                "x-ratelimit-remaining-tokens": "7000",
                "x-ratelimit-reset-tokens": "7.66s",
              },
              sse: ["Hello ", "world."],
            }
          : OK_SSE,
      0,
    );

    const first = await collect(adapter);
    expect(first.error).toBeNull();
    expect(tokensOf(first.events)).toBe("Hello world.");
    expect(registry.waitMs(adapter.rateLimitKey)).toBe(179_560);

    const second = await collect(adapter);
    expect(second.error).toBeInstanceOf(AdapterError);
    expect((second.error as AdapterError).code).toBe("llm_rate_limit");
    expect(srv.requests).toHaveLength(1);
  });

  it("a 200 stream with x-ratelimit-remaining-tokens 0 makes the model wait for reset-tokens", async () => {
    const { srv, registry, adapter } = await setup(
      (n) =>
        n === 1
          ? {
              status: 200,
              headers: {
                "x-ratelimit-remaining-requests": "42",
                "x-ratelimit-reset-requests": "14m24s",
                "x-ratelimit-remaining-tokens": "0",
                "x-ratelimit-reset-tokens": "7.66s",
              },
              sse: ["ok"],
            }
          : OK_SSE,
      0,
    );

    const first = await collect(adapter);
    expect(first.error).toBeNull();
    expect(registry.waitMs(adapter.rateLimitKey)).toBe(7_660);

    const second = await collect(adapter);
    expect((second.error as AdapterError).code).toBe("llm_rate_limit");
    expect(srv.requests).toHaveLength(1);
  });

  it("remaining values above 0 cause no skip", async () => {
    const { srv, registry, adapter } = await setup(
      () => ({
        status: 200,
        headers: {
          "x-ratelimit-remaining-requests": "5",
          "x-ratelimit-reset-requests": "2m59.56s",
          "x-ratelimit-remaining-tokens": "100",
          "x-ratelimit-reset-tokens": "7.66s",
        },
        sse: ["ok"],
      }),
      0,
    );
    const first = await collect(adapter);
    const second = await collect(adapter);
    expect(first.error).toBeNull();
    expect(second.error).toBeNull();
    expect(srv.requests).toHaveLength(2);
    expect(registry.waitMs(adapter.rateLimitKey)).toBe(0);
  });

  it("the skip ends at the reset time of the fake clock (retry-after 7)", async () => {
    const T = 50_000;
    const { srv, clock, adapter } = await setup((n) => (n === 1 ? RATE_LIMIT_429 : OK_SSE), T);

    const first = await collect(adapter);
    expect((first.error as AdapterError).statusCode).toBe(429);
    expect(srv.requests).toHaveLength(1);

    clock.nowMs = T + 6_999;
    const during = await collect(adapter);
    expect((during.error as AdapterError).code).toBe("llm_rate_limit");
    expect(srv.requests).toHaveLength(1);

    clock.nowMs = T + 7_000;
    const after = await collect(adapter);
    expect(after.error).toBeNull();
    expect(tokensOf(after.events)).toBe("ok");
    expect(srv.requests).toHaveLength(2);
  });

  it("an aborted signal during a skip gives only done/abort, sends no request and writes no skip log", async () => {
    const { srv, registry, adapter, records } = await setup(
      (n) => (n === 1 ? RATE_LIMIT_429 : OK_SSE),
      1_000,
    );
    await collect(adapter);
    expect(registry.waitMs(adapter.rateLimitKey)).toBe(7_000);

    const ac = new AbortController();
    ac.abort();
    const aborted = await collect(adapter, ac.signal);
    expect(aborted.error).toBeNull();
    expect(aborted.events).toEqual([{ type: "done", finishReason: "abort" }]);
    expect(srv.requests).toHaveLength(1);
    expect(records.filter((r) => r.msg === "llm_rate_limit_skip")).toHaveLength(0);

    // The abort does not clear the memory: the next stream is still skipped.
    expect(registry.waitMs(adapter.rateLimitKey)).toBe(7_000);
    const next = await collect(adapter);
    expect((next.error as AdapterError).code).toBe("llm_rate_limit");
    expect(srv.requests).toHaveLength(1);
  });

  it("with no rateLimits option, each stream sends its request as before", async () => {
    const { srv, adapter } = await setup(() => RATE_LIMIT_429, 1_000, false);
    expect(adapter.rateLimits).toBeUndefined();
    const first = await collect(adapter);
    const second = await collect(adapter);
    expect((first.error as AdapterError).statusCode).toBe(429);
    expect((second.error as AdapterError).statusCode).toBe(429);
    expect(srv.requests).toHaveLength(2);
  });

  it("has the name, base URL, key and no-authorization options", async () => {
    const srv = await startMock(() => OK_SSE);
    servers.push(srv);
    const dispatcher = new Agent({ allowH2: false });
    agents.push(dispatcher);
    const registry = new LlmRateLimitRegistry({ now: () => 0 });

    const plain = new GroqLlmAdapter({
      apiKey: API_KEY,
      model: MODEL,
      baseUrl: `${srv.baseUrl}/`,
      dispatcher,
    });
    expect(plain.name).toBe("groq");
    expect(plain.model).toBe(MODEL);
    expect(plain.baseUrl).toBe(srv.baseUrl);
    expect(plain.rateLimitKey).toBe(llmRateLimitKey("groq", srv.baseUrl, MODEL));

    const named = new GroqLlmAdapter({
      apiKey: "",
      model: "mock-model",
      name: "mock",
      baseUrl: srv.baseUrl,
      dispatcher,
      rateLimits: registry,
    });
    expect(named.name).toBe("mock");
    expect(named.rateLimits).toBe(registry);
    expect(named.rateLimitKey).toBe(`mock|${srv.baseUrl}|mock-model`);

    const result = await collect(named);
    expect(result.error).toBeNull();
    await named.prewarm();
    const post = srv.requests.find((r) => r.method === "POST");
    const get = srv.requests.find((r) => r.method === "GET");
    expect(post).toBeDefined();
    expect(get).toBeDefined();
    expect(post!.headers.authorization).toBeUndefined();
    expect(get!.headers.authorization).toBeUndefined();
    expect(post!.body.model).toBe("mock-model");

    const keyed = await collect(plain);
    expect(keyed.error).toBeNull();
    const posts = srv.requests.filter((r) => r.method === "POST");
    expect(posts.at(-1)!.headers.authorization).toBe(`Bearer ${API_KEY}`);
  });
});
