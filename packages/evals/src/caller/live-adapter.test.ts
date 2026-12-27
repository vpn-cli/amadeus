import { createServer, type IncomingMessage } from "node:http";
import { GroqLlmAdapter } from "@amadeus/server/src/adapters/llm/groq.js";
import { afterEach, describe, expect, it } from "vitest";
import { resolveCallerConfig } from "./config.js";
import { createLiveCallerAdapter, createLocalCallerAdapter } from "./live-adapter.js";

describe("createLiveCallerAdapter", () => {
  it("makes an adapter for the caller model and sends no request", () => {
    // The test only makes the adapter. It calls no stream, so it sends no request and needs no key.
    const adapter = createLiveCallerAdapter({ apiKey: "test-key", config: resolveCallerConfig() });

    expect(adapter).toBeInstanceOf(GroqLlmAdapter);
    expect(adapter.model).toBe("openai/gpt-oss-20b");
    expect(adapter.name).toBe("groq");
  });

  it("uses the model of the config", () => {
    const adapter = createLiveCallerAdapter({
      apiKey: "test-key",
      config: resolveCallerConfig({ model: "openai/gpt-oss-120b" }),
    });

    expect(adapter).toBeInstanceOf(GroqLlmAdapter);
    expect(adapter.model).toBe("openai/gpt-oss-120b");
  });
});

describe("createLocalCallerAdapter", () => {
  const closers: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const close of closers.splice(0)) {
      await close();
    }
  });

  it("makes a local adapter that sends the caller settings with no authorization header", async () => {
    const requests: { readonly headers: IncomingMessage["headers"]; readonly body: Record<string, unknown> }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        requests.push({
          headers: req.headers,
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
        });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '{"done":true,"say":""}' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
        res.end("data: [DONE]\n\n");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected a numeric listen port");
    }

    const adapter = createLocalCallerAdapter({
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      config: resolveCallerConfig({ model: "qwen3-4b-instruct-2507" }),
    });
    expect(adapter).toBeInstanceOf(GroqLlmAdapter);
    expect(adapter.name).toBe("local");
    expect(adapter.model).toBe("qwen3-4b-instruct-2507");

    let text = "";
    for await (const event of adapter.stream([{ role: "user", content: "Play the caller." }], [], new AbortController().signal)) {
      if (event.type === "token") {
        text += event.text;
      }
    }
    expect(text).toBe('{"done":true,"say":""}');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers.authorization).toBeUndefined();
    expect(requests[0]?.body.model).toBe("qwen3-4b-instruct-2507");
    expect(requests[0]?.body.temperature).toBe(0);
    expect(requests[0]?.body.max_tokens).toBe(1024);
    expect(requests[0]?.body).not.toHaveProperty("reasoning_effort");
  });

  it("throws an Error that names LOCAL_LLM_BASE_URL for a value that is not a URL", () => {
    expect(() =>
      createLocalCallerAdapter({ baseUrl: "not a url", config: resolveCallerConfig({ model: "m" }) }),
    ).toThrow(/Invalid LOCAL_LLM_BASE_URL/);
  });
});
