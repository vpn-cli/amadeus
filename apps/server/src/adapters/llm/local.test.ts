import { createServer, type IncomingMessage } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { Agent } from "undici";
import type { LlmStreamEvent } from "../types.js";
import type { GroqLlmAdapter } from "./groq.js";
import { createLocalLlmAdapter, parseLocalLlmBaseUrl } from "./local.js";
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
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Local reply." } }] })}\n\n`);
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

describe("local OpenAI-compatible server vendor file", () => {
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

  it("parseLocalLlmBaseUrl trims, removes a trailing slash and accepts only http and https", () => {
    expect(parseLocalLlmBaseUrl("http://127.0.0.1:8080/v1/")).toBe("http://127.0.0.1:8080/v1");
    expect(parseLocalLlmBaseUrl("  http://127.0.0.1:8080/v1  ")).toBe("http://127.0.0.1:8080/v1");
    expect(parseLocalLlmBaseUrl("https://llm.example.test/v1")).toBe("https://llm.example.test/v1");
    expect(() => parseLocalLlmBaseUrl("ftp://host/v1")).toThrow(/^Invalid LOCAL_LLM_BASE_URL/);
    expect(() => parseLocalLlmBaseUrl("not a url")).toThrow(/^Invalid LOCAL_LLM_BASE_URL/);
    expect(() => parseLocalLlmBaseUrl("")).toThrow(/^Invalid LOCAL_LLM_BASE_URL/);
  });

  it.each([
    ["a value that is not a URL", "http://alice:s3#cret@10.0.0.5:8081/v1", "Invalid LOCAL_LLM_BASE_URL: the value is not a URL"],
    [
      "a user name and a password",
      "http://alice:s3cret@10.0.0.5:8081/v1",
      "Invalid LOCAL_LLM_BASE_URL: the URL must have no user name and no password",
    ],
    [
      "a user name only",
      "http://alice@10.0.0.5:8081/v1",
      "Invalid LOCAL_LLM_BASE_URL: the URL must have no user name and no password",
    ],
  ])("parseLocalLlmBaseUrl refuses %s, and the error does not hold the value", (_name, value, message) => {
    let thrown: unknown;
    try {
      parseLocalLlmBaseUrl(value);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe(message);
  });

  it("a local entry sends POST LOCAL_LLM_BASE_URL + /chat/completions with no authorization header", async () => {
    const srv = await startMock();
    servers.push(srv);
    const dispatcher = new Agent({ allowH2: false });
    agents.push(dispatcher);
    const adapter = createLocalLlmAdapter({
      baseUrl: `${srv.origin}/v1/`,
      model: "qwen3-4b-instruct",
      dispatcher,
    });
    expect(adapter.name).toBe("local");
    expect(adapter.model).toBe("qwen3-4b-instruct");
    expect(adapter.baseUrl).toBe(`${srv.origin}/v1`);

    const result = await collect(adapter);
    expect(result.error).toBeNull();
    expect(result.events.filter((e) => e.type === "token")).toEqual([
      { type: "token", text: "Local reply." },
    ]);

    expect(srv.requests).toHaveLength(1);
    const req = srv.requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.url).toBe("/v1/chat/completions");
    expect(req.headers.authorization).toBeUndefined();
    expect(req.body.model).toBe("qwen3-4b-instruct");
    expect("reasoning_effort" in req.body).toBe(false);
    expect("reasoning_format" in req.body).toBe(false);
  });

  it("throws for a wrong base URL and passes the shared rate-limit memory", () => {
    expect(() => createLocalLlmAdapter({ baseUrl: "ftp://host/v1", model: "qwen3-4b-instruct" })).toThrow(
      /^Invalid LOCAL_LLM_BASE_URL/,
    );
    const registry = new LlmRateLimitRegistry({ now: () => 0 });
    const adapter = createLocalLlmAdapter({
      baseUrl: "http://127.0.0.1:8080/v1",
      model: "qwen3-4b-instruct",
      rateLimits: registry,
    });
    expect(adapter.rateLimits).toBe(registry);
    expect(adapter.rateLimitKey).toBe("local|http://127.0.0.1:8080/v1|qwen3-4b-instruct");
  });
});
