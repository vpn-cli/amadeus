import { createServer, type IncomingMessage } from "node:http";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SystemClock } from "../runtime/clock.js";
import { NodeTimerScheduler } from "../runtime/timers.js";
import { loadLlmModels, prepareAgentAdapters, type PreparedAgentAdapters } from "./factory.js";
import type { GroqLlmAdapterOptions } from "./llm/groq.js";
import type { LlmAdapter } from "./types.js";

/**
 * The optional temperature and maxTokens of an LLM_MODELS entry go to the adapter
 * of that entry only. The adapter is the real class: the mock only records its
 * options. One test streams to a local mock server. No test needs a key.
 */
const recorded = vi.hoisted(() => ({
  options: [] as GroqLlmAdapterOptions[],
  agents: [] as { close(): Promise<void> }[],
}));

vi.mock("./llm/groq.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./llm/groq.js")>();
  class RecordingGroqLlmAdapter extends actual.GroqLlmAdapter {
    constructor(options: GroqLlmAdapterOptions) {
      recorded.options.push(options);
      super(options);
    }
  }
  return {
    ...actual,
    GroqLlmAdapter: RecordingGroqLlmAdapter,
    createGroqHttpAgent: () => {
      const agent = actual.createGroqHttpAgent();
      recorded.agents.push(agent);
      return agent;
    },
  };
});

const BASE_ENV = { LLM_PROVIDER: "groq", GROQ_API_KEY: "test-groq-key" } as const;
const LOCAL_ENTRY = { provider: "local", model: "qwen3-4b-instruct-2507", reasoningEffort: "low" } as const;
const GROQ_ENTRY = {
  provider: "groq",
  model: "openai/gpt-oss-20b",
  reasoningEffort: "low",
  reasoningFormat: "parsed",
} as const;

function chainAdapters(prepared: PreparedAgentAdapters): readonly LlmAdapter[] {
  recorded.options.length = 0;
  return prepared.createAdapters({
    sessionId: "s-entry-options",
    clock: new SystemClock(),
    scheduler: new NodeTimerScheduler(),
    config: prepared.sessionConfig,
  }).llmAdapters;
}

beforeEach(() => {
  recorded.options.length = 0;
});

afterAll(async () => {
  await Promise.all(recorded.agents.map((agent) => agent.close()));
});

describe("LLM_MODELS entry temperature and maxTokens", () => {
  it("loadLlmModels keeps the 2 fields of an entry", () => {
    expect(
      loadLlmModels({
        LLM_MODELS: JSON.stringify([{ ...LOCAL_ENTRY, temperature: 0, maxTokens: 128 }, GROQ_ENTRY]),
      }),
    ).toEqual([{ ...LOCAL_ENTRY, temperature: 0, maxTokens: 128 }, GROQ_ENTRY]);
  });

  it("a bad value throws Invalid LLM_MODELS with the path of the field", () => {
    const cases = [
      { entry: { ...LOCAL_ENTRY, temperature: 2.5 }, path: /0\.temperature/ },
      { entry: { ...LOCAL_ENTRY, temperature: -1 }, path: /0\.temperature/ },
      { entry: { ...LOCAL_ENTRY, maxTokens: 8 }, path: /0\.maxTokens/ },
      { entry: { ...LOCAL_ENTRY, maxTokens: 5000 }, path: /0\.maxTokens/ },
      { entry: { ...LOCAL_ENTRY, maxTokens: 64.5 }, path: /0\.maxTokens/ },
    ];
    for (const { entry, path } of cases) {
      let message = "";
      try {
        loadLlmModels({ LLM_MODELS: JSON.stringify([entry]) });
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toMatch(/^Invalid LLM_MODELS: /);
      expect(message).toMatch(path);
    }
    // A bad value also stops the server start.
    expect(() =>
      prepareAgentAdapters({
        env: {
          ...BASE_ENV,
          LOCAL_LLM_BASE_URL: "http://127.0.0.1:8081/v1",
          LLM_MODELS: JSON.stringify([{ ...LOCAL_ENTRY, maxTokens: 5000 }]),
        },
      }),
    ).toThrow(/^Invalid LLM_MODELS: 0\.maxTokens/);
  });

  it("passes the values of each entry to its own adapter, and no value to an entry without them", () => {
    const prepared = prepareAgentAdapters({
      env: {
        ...BASE_ENV,
        LOCAL_LLM_BASE_URL: "http://127.0.0.1:8081/v1",
        GEMINI_API_KEY: "test-gemini-key",
        CLOUDFLARE_ACCOUNT_ID: "test-account",
        CLOUDFLARE_API_TOKEN: "test-cf-token",
        LLM_MODELS: JSON.stringify([
          { ...LOCAL_ENTRY, temperature: 0, maxTokens: 128 },
          GROQ_ENTRY,
          { provider: "gemini", model: "gemini-3.5-flash-lite", reasoningEffort: "minimal", temperature: 0.5 },
          { provider: "cloudflare", model: "@cf/google/gemma-4-26b-a4b-it", reasoningEffort: "low", maxTokens: 256 },
        ]),
      },
    });
    expect(prepared.sessionConfig.llmModels[0]).toEqual({ ...LOCAL_ENTRY, temperature: 0, maxTokens: 128 });
    const adapters = chainAdapters(prepared);
    expect(adapters.map((adapter) => adapter.name)).toEqual(["local", "groq", "gemini", "cloudflare"]);
    expect(recorded.options).toHaveLength(4);
    const [local, groq, gemini, cloudflare] = recorded.options;
    expect(local?.temperature).toBe(0);
    expect(local?.maxTokens).toBe(128);
    expect(local !== undefined && "temperature" in local).toBe(true);
    expect(groq !== undefined && "temperature" in groq).toBe(false);
    expect(groq !== undefined && "maxTokens" in groq).toBe(false);
    expect(gemini?.temperature).toBe(0.5);
    expect(gemini !== undefined && "maxTokens" in gemini).toBe(false);
    expect(cloudflare?.maxTokens).toBe(256);
    expect(cloudflare !== undefined && "temperature" in cloudflare).toBe(false);
  });

  it("the default chain gets no temperature and no maxTokens, as before", () => {
    chainAdapters(prepareAgentAdapters({ env: BASE_ENV }));
    expect(recorded.options).toHaveLength(3);
    for (const options of recorded.options) {
      expect("temperature" in options).toBe(false);
      expect("maxTokens" in options).toBe(false);
    }
  });
});

interface RecordedRequest {
  readonly headers: IncomingMessage["headers"];
  readonly body: Record<string, unknown>;
}

describe("LLM_MODELS entry temperature and maxTokens: the request body", () => {
  const closers: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const close of closers.splice(0)) {
      await close();
    }
  });

  it("a local entry sends its temperature and max_tokens, and no authorization header", async () => {
    const requests: RecordedRequest[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        requests.push({
          headers: req.headers,
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
        });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hi." } }] })}\n\n`);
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

    const prepared = prepareAgentAdapters({
      env: {
        ...BASE_ENV,
        LOCAL_LLM_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
        LLM_MODELS: JSON.stringify([{ ...LOCAL_ENTRY, temperature: 0, maxTokens: 128 }]),
      },
    });
    const [adapter] = chainAdapters(prepared);
    if (adapter === undefined) {
      throw new Error("Expected one chain adapter");
    }
    const events: string[] = [];
    for await (const event of adapter.stream(
      [{ role: "user", content: "Hi" }],
      [],
      new AbortController().signal,
    )) {
      events.push(event.type);
    }
    expect(events.at(-1)).toBe("done");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers.authorization).toBeUndefined();
    expect(requests[0]?.body.model).toBe("qwen3-4b-instruct-2507");
    expect(requests[0]?.body.temperature).toBe(0);
    expect(requests[0]?.body.max_tokens).toBe(128);
    expect(requests[0]?.body).not.toHaveProperty("reasoning_effort");
  });
});
