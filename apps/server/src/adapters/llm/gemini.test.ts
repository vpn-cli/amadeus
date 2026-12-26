import { createServer, type IncomingMessage } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { Agent } from "undici";
import { AdapterError, type LlmStreamEvent } from "../types.js";
import {
  createGeminiLlmAdapter,
  GEMINI_OPENAI_BASE_URL,
  normalizeGeminiModelId,
} from "./gemini.js";
import type { GroqLlmAdapter } from "./groq.js";
import { LlmRateLimitRegistry } from "./rate-limits.js";

interface RecordedRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: IncomingMessage["headers"];
  readonly body: Record<string, unknown>;
}

interface MockServer {
  readonly origin: string;
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}

/** A local mock of the OpenAI-compatible endpoint. With status429, each POST gets HTTP 429 with retry-after 7. */
async function startMock(status429 = false): Promise<MockServer> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (status429) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "7" });
        res.end(JSON.stringify({ error: { message: "Resource has been exhausted" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hi from mock." } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected numeric listen port");
  }
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    requests,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function collect(adapter: GroqLlmAdapter): Promise<{ events: LlmStreamEvent[]; error: unknown }> {
  const events: LlmStreamEvent[] = [];
  let error: unknown = null;
  try {
    for await (const ev of adapter.stream(
      [{ role: "user", content: "Hi" }],
      [],
      new AbortController().signal,
    )) {
      events.push(ev);
    }
  } catch (err) {
    error = err;
  }
  return { events, error };
}

describe("Gemini vendor file (OpenAI-compatible endpoint)", () => {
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

  async function mockAndAgent(status429 = false): Promise<{ srv: MockServer; dispatcher: Agent }> {
    const srv = await startMock(status429);
    servers.push(srv);
    const dispatcher = new Agent({ allowH2: false });
    agents.push(dispatcher);
    return { srv, dispatcher };
  }

  it("normalizeGeminiModelId removes one leading models/ prefix and trims", () => {
    expect(normalizeGeminiModelId("models/gemini-3.5-flash-lite")).toBe("gemini-3.5-flash-lite");
    expect(normalizeGeminiModelId("gemini-3.5-flash-lite")).toBe("gemini-3.5-flash-lite");
    expect(normalizeGeminiModelId("  models/gemini-3.1-flash-lite ")).toBe("gemini-3.1-flash-lite");
  });

  it("a model id with the models/ prefix is sent with no prefix", async () => {
    const { srv, dispatcher } = await mockAndAgent();
    const adapter = createGeminiLlmAdapter({
      apiKey: "test-gemini-key",
      model: "models/gemini-3.5-flash-lite",
      reasoningEffort: "minimal",
      baseUrl: `${srv.origin}/v1beta/openai`,
      dispatcher,
    });
    expect(adapter.name).toBe("gemini");
    expect(adapter.model).toBe("gemini-3.5-flash-lite");

    const result = await collect(adapter);
    expect(result.error).toBeNull();
    expect(result.events.filter((e) => e.type === "token")).toEqual([
      { type: "token", text: "Hi from mock." },
    ]);
    expect(srv.requests).toHaveLength(1);
    const req = srv.requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.url).toBe("/v1beta/openai/chat/completions");
    expect(req.headers.authorization).toBe("Bearer test-gemini-key");
    expect(req.body.model).toBe("gemini-3.5-flash-lite");
    expect(req.body.reasoning_effort).toBe("minimal");
    expect("reasoning_format" in req.body).toBe(false);
  });

  it("a model id with no prefix is sent unchanged", async () => {
    const { srv, dispatcher } = await mockAndAgent();
    const adapter = createGeminiLlmAdapter({
      apiKey: "test-gemini-key",
      model: "gemini-3.5-flash-lite",
      reasoningEffort: "minimal",
      baseUrl: `${srv.origin}/v1beta/openai`,
      dispatcher,
    });
    expect(adapter.name).toBe("gemini");
    expect(adapter.model).toBe("gemini-3.5-flash-lite");

    const result = await collect(adapter);
    expect(result.error).toBeNull();
    expect(srv.requests).toHaveLength(1);
    const req = srv.requests[0]!;
    expect(req.url).toBe("/v1beta/openai/chat/completions");
    expect(req.headers.authorization).toBe("Bearer test-gemini-key");
    expect(req.body.model).toBe("gemini-3.5-flash-lite");
    expect(req.body.reasoning_effort).toBe("minimal");
    expect("reasoning_format" in req.body).toBe(false);
  });

  it("sends no reasoning_effort when the option is not given, and passes maxTokens and temperature", async () => {
    const { srv, dispatcher } = await mockAndAgent();
    const adapter = createGeminiLlmAdapter({
      apiKey: "test-gemini-key",
      model: "gemini-3.1-flash-lite",
      baseUrl: `${srv.origin}/v1beta/openai`,
      dispatcher,
      maxTokens: 77,
      temperature: 0.5,
    });
    await collect(adapter);
    const body = srv.requests[0]!.body;
    expect("reasoning_effort" in body).toBe(false);
    expect("reasoning_format" in body).toBe(false);
    expect(body.max_tokens).toBe(77);
    expect(body.temperature).toBe(0.5);
  });

  it("uses the Google OpenAI-compatible base URL by default", () => {
    expect(GEMINI_OPENAI_BASE_URL).toBe("https://generativelanguage.googleapis.com/v1beta/openai");
    const adapter = createGeminiLlmAdapter({
      apiKey: "test-gemini-key",
      model: "models/gemini-3.5-flash-lite",
    });
    expect(adapter.baseUrl).toBe(GEMINI_OPENAI_BASE_URL);
    expect(adapter.rateLimits).toBeUndefined();
  });

  it("passes the shared rate-limit memory: after a 429 with retry-after 7, the next stream sends no request", async () => {
    const { srv, dispatcher } = await mockAndAgent(true);
    const clock = { nowMs: 1_000 };
    const registry = new LlmRateLimitRegistry({ now: () => clock.nowMs });
    const adapter = createGeminiLlmAdapter({
      apiKey: "test-gemini-key",
      model: "gemini-3.5-flash-lite",
      reasoningEffort: "minimal",
      baseUrl: `${srv.origin}/v1beta/openai`,
      dispatcher,
      rateLimits: registry,
    });
    expect(adapter.rateLimits).toBe(registry);
    expect(adapter.rateLimitKey.startsWith("gemini|")).toBe(true);

    const first = await collect(adapter);
    expect((first.error as AdapterError).statusCode).toBe(429);
    const second = await collect(adapter);
    expect(second.error).toBeInstanceOf(AdapterError);
    expect((second.error as AdapterError).code).toBe("llm_rate_limit");
    expect(srv.requests).toHaveLength(1);
    expect(registry.waitMs(adapter.rateLimitKey)).toBe(7_000);
  });
});
