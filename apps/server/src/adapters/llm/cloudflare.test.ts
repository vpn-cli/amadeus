import { createServer, type IncomingMessage } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { Agent } from "undici";
import type { LlmStreamEvent } from "../types.js";
import {
  CLOUDFLARE_API_BASE_URL,
  cloudflareBaseUrl,
  createCloudflareLlmAdapter,
} from "./cloudflare.js";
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

async function startMock(): Promise<MockServer> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hello " } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "from Workers AI." } }] })}\n\n`);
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

describe("Cloudflare Workers AI vendor file (OpenAI-compatible endpoint)", () => {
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

  it("builds the account base URL", () => {
    expect(CLOUDFLARE_API_BASE_URL).toBe("https://api.cloudflare.com/client/v4");
    expect(cloudflareBaseUrl("abc123")).toBe(
      "https://api.cloudflare.com/client/v4/accounts/abc123/ai/v1",
    );
    expect(cloudflareBaseUrl(" abc123 ")).toBe(
      "https://api.cloudflare.com/client/v4/accounts/abc123/ai/v1",
    );
    expect(cloudflareBaseUrl("a/b")).toBe(
      "https://api.cloudflare.com/client/v4/accounts/a%2Fb/ai/v1",
    );
  });

  it("a cloudflare entry sends POST /client/v4/accounts/<account>/ai/v1/chat/completions with the token", async () => {
    const srv = await startMock();
    servers.push(srv);
    const dispatcher = new Agent({ allowH2: false });
    agents.push(dispatcher);
    const accountPath = new URL(cloudflareBaseUrl("abc123")).pathname;
    const adapter = createCloudflareLlmAdapter({
      accountId: "abc123",
      apiToken: "test-cf-token",
      model: "@cf/google/gemma-4-26b-a4b-it",
      baseUrl: `${srv.origin}${accountPath}`,
      dispatcher,
    });
    expect(adapter.name).toBe("cloudflare");
    expect(adapter.model).toBe("@cf/google/gemma-4-26b-a4b-it");

    const result = await collect(adapter);
    expect(result.error).toBeNull();
    expect(result.events.filter((e) => e.type === "token")).toEqual([
      { type: "token", text: "Hello " },
      { type: "token", text: "from Workers AI." },
    ]);
    expect(result.events.at(-1)).toMatchObject({ type: "done", finishReason: "stop" });

    expect(srv.requests).toHaveLength(1);
    const req = srv.requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.url).toBe("/client/v4/accounts/abc123/ai/v1/chat/completions");
    expect(req.headers.authorization).toBe("Bearer test-cf-token");
    expect(req.body.model).toBe("@cf/google/gemma-4-26b-a4b-it");
    expect("reasoning_effort" in req.body).toBe(false);
    expect("reasoning_format" in req.body).toBe(false);
  });

  it("uses the account base URL by default and passes the shared rate-limit memory", () => {
    const registry = new LlmRateLimitRegistry({ now: () => 0 });
    const adapter = createCloudflareLlmAdapter({
      accountId: "abc123",
      apiToken: "test-cf-token",
      model: "@cf/google/gemma-4-26b-a4b-it",
      rateLimits: registry,
    });
    expect(adapter.baseUrl).toBe(cloudflareBaseUrl("abc123"));
    expect(adapter.rateLimits).toBe(registry);
    expect(adapter.rateLimitKey.startsWith("cloudflare|")).toBe(true);
  });
});
