import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { Agent } from "undici";
import { AdapterError, type LlmStreamEvent } from "../types.js";
import { GroqLlmAdapter } from "./groq.js";

interface RecordedRequest {
  readonly headers: IncomingMessage["headers"];
  readonly body: Record<string, unknown>;
}

interface MockHttpServer {
  readonly baseUrl: string;
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}

async function startMockGroqServer(
  handler: (
    req: RecordedRequest,
    res: ServerResponse,
    rawReq: IncomingMessage,
  ) => void | Promise<void>,
): Promise<MockHttpServer> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      const recorded: RecordedRequest = { headers: req.headers, body: parsed };
      requests.push(recorded);
      void handler(recorded, res, req);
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

describe("GroqLlmAdapter", () => {
  const servers: MockHttpServer[] = [];
  const agents: Agent[] = [];

  afterEach(async () => {
    for (const a of agents.splice(0)) {
      await a.close();
    }
    for (const s of servers.splice(0)) {
      await s.close();
    }
  });

  it("streams content tokens while filtering reasoning fields and <think> tags", async () => {
    const srv = await startMockGroqServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { reasoning: "hidden chain", content: "" } }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [
            { delta: { reasoning_content: "more thoughts", content: "<think>skip" } },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: " this</think>Hello " } }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "world." }, finish_reason: "stop" }],
          x_groq: {
            usage: { prompt_tokens: 42, completion_tokens: 5, queue_time: 0.057 },
          },
        })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
    });
    servers.push(srv);

    const dispatcher = new Agent({ allowH2: false });
    agents.push(dispatcher);
    const adapter = new GroqLlmAdapter({
      apiKey: "groq-secret",
      model: "qwen/qwen3.8-27b",
      reasoningEffort: "low",
      reasoningFormat: "parsed",
      baseUrl: srv.baseUrl,
      dispatcher,
    });

    const events: LlmStreamEvent[] = [];
    for await (const ev of adapter.stream(
      [{ role: "user", content: "Hi" }],
      [],
      new AbortController().signal,
    )) {
      events.push(ev);
    }

    expect(srv.requests).toHaveLength(1);
    expect(srv.requests[0]!.headers.authorization).toBe("Bearer groq-secret");
    expect(srv.requests[0]!.body).toMatchObject({
      model: "qwen/qwen3.8-27b",
      stream: true,
      reasoning_effort: "low",
      reasoning_format: "parsed",
    });
    expect(events).toEqual([
      { type: "token", text: "Hello " },
      { type: "token", text: "world." },
      {
        type: "done",
        finishReason: "stop",
        usage: { promptTokens: 42, completionTokens: 5, queueTimeMs: 57 },
      },
    ]);
  });

  it("assembles streamed tool call chunks alongside preToolText", async () => {
    const srv = await startMockGroqServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "Checking " } }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "order 1042." } }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    function: { name: "get_order_status", arguments: '{"order_' },
                  },
                ],
              },
            },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              finish_reason: "tool_calls",
              delta: {
                tool_calls: [{ index: 0, function: { arguments: 'id":"1042"}' } }],
              },
            },
          ],
        })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
    });
    servers.push(srv);

    const dispatcher = new Agent({ allowH2: false });
    agents.push(dispatcher);
    const adapter = new GroqLlmAdapter({
      apiKey: "groq-secret",
      model: "qwen/qwen3.8-27b",
      baseUrl: srv.baseUrl,
      dispatcher,
    });

    const events: LlmStreamEvent[] = [];
    for await (const ev of adapter.stream(
      [{ role: "user", content: "Status of 1042?" }],
      [
        {
          name: "get_order_status",
          description: "Lookup order",
          parametersJsonSchema: { type: "object", properties: { order_id: { type: "string" } } },
        },
      ],
      new AbortController().signal,
    )) {
      events.push(ev);
    }

    expect(events).toEqual([
      { type: "token", text: "Checking " },
      { type: "token", text: "order 1042." },
      {
        type: "tool_call",
        id: "call_1",
        name: "get_order_status",
        argumentsJson: '{"order_id":"1042"}',
      },
      { type: "done", finishReason: "tool_calls" },
    ]);
  });

  it("maps 401/403 non-retryable and 429 + SSE tool_use_failed retryable AdapterError", async () => {
    let mode: "401" | "429" | "sse_tool" = "401";
    const srv = await startMockGroqServer((_req, res) => {
      if (mode === "401") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
        return;
      }
      if (mode === "429") {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Rate limit reached" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `event: error\ndata: ${JSON.stringify({
          error: { code: "tool_use_failed", message: "Bad tool call JSON" },
        })}\n\n`,
      );
      res.end();
    });
    servers.push(srv);

    const dispatcher = new Agent({ allowH2: false });
    agents.push(dispatcher);
    const adapter = new GroqLlmAdapter({
      apiKey: "groq-secret",
      model: "qwen/qwen3.8-27b",
      baseUrl: srv.baseUrl,
      dispatcher,
    });

    const drain = async (): Promise<void> => {
      for await (const ev of adapter.stream(
        [{ role: "user", content: "Hi" }],
        [],
        new AbortController().signal,
      )) {
        void ev;
      }
    };

    try {
      await drain();
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(AdapterError);
      expect((err as AdapterError).stage).toBe("llm");
      expect((err as AdapterError).retryable).toBe(false);
    }

    mode = "429";
    try {
      await drain();
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(AdapterError);
      expect((err as AdapterError).retryable).toBe(true);
      expect((err as AdapterError).code).toBe("llm_rate_limit");
    }

    mode = "sse_tool";
    try {
      await drain();
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(AdapterError);
      expect((err as AdapterError).retryable).toBe(true);
      expect((err as AdapterError).code).toBe("llm_tool_use_failed");
    }
  });

  it("stops cleanly with finishReason abort when AbortSignal aborts mid-stream", async () => {
    const ac = new AbortController();
    const srv = await startMockGroqServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "First " } }] })}\n\n`,
      );
      setTimeout(() => ac.abort(), 15);
    });
    servers.push(srv);

    const dispatcher = new Agent({ allowH2: false });
    agents.push(dispatcher);
    const adapter = new GroqLlmAdapter({
      apiKey: "groq-secret",
      model: "qwen/qwen3.8-27b",
      baseUrl: srv.baseUrl,
      dispatcher,
    });

    const events: LlmStreamEvent[] = [];
    for await (const ev of adapter.stream(
      [{ role: "user", content: "Hi" }],
      [],
      ac.signal,
    )) {
      events.push(ev);
    }

    expect(events).toEqual([
      { type: "token", text: "First " },
      { type: "done", finishReason: "abort" },
    ]);
  });
});
