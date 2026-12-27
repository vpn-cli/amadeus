import { createServer, type IncomingMessage } from "node:http";
import type { TranscriptItem } from "@amadeus/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSummaryLlmAdapter } from "../adapters/factory.js";
import { buildApp, getCallSummarizer } from "../app.js";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import type { AgentHandlerOptions } from "../agent/handler.js";
import { VirtualClock } from "../runtime/clock.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import { parseSummaryReply } from "./parse.js";
import { buildSummaryRequest, SUMMARY_PROMPT_VERSION } from "./prompt.js";

/**
 * CALL_SUMMARY_PROVIDER=local: the summary request goes to a local mock server, and
 * a missing LOCAL_LLM_BASE_URL stops the start. No test needs a key or the network.
 */

const REPLY =
  '{"intent":"Check an order","orders":[{"order_id":"1042","status":"shipped"}],"result":"The agent gave the status.","follow_up":null}';

interface RecordedRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: IncomingMessage["headers"];
  readonly body: Record<string, unknown>;
}

const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const close of closers.splice(0)) {
    await close();
  }
});

async function startMock(): Promise<{ readonly origin: string; readonly requests: RecordedRequest[] }> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
      });
      res.writeHead(200, { "content-type": "text/event-stream" });
      // The reply comes in 2 parts, as a real stream.
      for (const part of [REPLY.slice(0, 40), REPLY.slice(40)]) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`);
      }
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
  return { origin: `http://127.0.0.1:${address.port}`, requests };
}

function item(turnId: number, role: "user" | "agent", text: string): TranscriptItem {
  return {
    turn_id: turnId,
    role,
    kind: "reply",
    text,
    spoken_text: role === "agent" ? text : null,
    played_ms: role === "agent" ? 1000 : null,
    interrupted: false,
    heard_estimated: false,
    tool_calls: [],
    created_at: 1_000 * turnId,
  };
}

describe("call summary with CALL_SUMMARY_PROVIDER=local: the request", () => {
  it("sends the summary request with no authorization header, and the reply parses", async () => {
    const mock = await startMock();
    const adapter = createSummaryLlmAdapter({
      model: "qwen3-4b-instruct-2507",
      provider: "local",
      scheduler: new VirtualTimerScheduler(new VirtualClock()),
      env: { LLM_PROVIDER: "groq", LOCAL_LLM_BASE_URL: `${mock.origin}/v1` },
      promptVersion: SUMMARY_PROMPT_VERSION,
    });
    const request = buildSummaryRequest({
      transcript: [item(1, "user", "Where is order 1042?"), item(1, "agent", "It has shipped.")],
      endReason: "user_end_call",
    });

    let text = "";
    let last = "";
    for await (const event of adapter.stream(request.messages, request.tools, new AbortController().signal)) {
      if (event.type === "token") {
        text += event.text;
      }
      last = event.type;
    }

    expect(last).toBe("done");
    expect(text).toBe(REPLY);
    expect(parseSummaryReply(text).ok).toBe(true);
    expect(mock.requests).toHaveLength(1);
    const sent = mock.requests[0];
    expect(sent?.method).toBe("POST");
    expect(sent?.url).toBe("/v1/chat/completions");
    expect(sent?.headers.authorization).toBeUndefined();
    expect(sent?.body.model).toBe("qwen3-4b-instruct-2507");
    expect(sent?.body.temperature).toBe(0);
    expect(sent?.body.max_tokens).toBe(1024);
    expect(sent?.body.stream).toBe(true);
    expect(sent?.body.messages).toEqual(request.messages);
    expect(sent?.body).not.toHaveProperty("reasoning_effort");
    expect(sent?.body).not.toHaveProperty("reasoning_format");
  });
});

type CreateAdapters = NonNullable<AgentHandlerOptions["createAdapters"]>;

/** Fake call adapters: the app then does not prepare the real call adapters. */
const createAdapters: CreateAdapters = ({ scheduler }) => ({
  vadAdapter: new FakeVadAdapter({ labels: [] }),
  sttAdapter: new FakeSttAdapter({ scheduler, defaultText: "Hello." }),
  llmAdapters: [new FakeLlmAdapter({ scheduler })],
  ttsAdapter: new FakeTtsAdapter({ scheduler }),
  toolExecutor: new FakeToolExecutor({ scheduler }),
});

describe("call summary with CALL_SUMMARY_PROVIDER=local: the server start", () => {
  function stubRealLlm(baseUrl: string): void {
    vi.stubEnv("VOICE_ADAPTERS", "fake");
    vi.stubEnv("LLM_PROVIDER", "groq");
    vi.stubEnv("GROQ_API_KEY", "");
    vi.stubEnv("CALL_SUMMARY", "on");
    vi.stubEnv("CALL_SUMMARY_PROVIDER", "local");
    vi.stubEnv("CALL_SUMMARY_MODEL", "qwen3-4b-instruct-2507");
    vi.stubEnv("LOCAL_LLM_BASE_URL", baseUrl);
  }

  it("a missing LOCAL_LLM_BASE_URL stops the start with an Error that names it", async () => {
    stubRealLlm("");
    await expect(
      buildApp({ logger: false, databasePath: ":memory:", agentOptions: { createAdapters } }),
    ).rejects.toThrow(/LOCAL_LLM_BASE_URL/);
  });

  it("starts with LOCAL_LLM_BASE_URL and no GROQ_API_KEY", async () => {
    stubRealLlm("http://127.0.0.1:8081/v1");
    const app = await buildApp({ logger: false, databasePath: ":memory:", agentOptions: { createAdapters } });
    closers.push(() => app.close());
    expect(getCallSummarizer(app)).not.toBeNull();
    const health = await app.inject({ method: "GET", url: "/healthz" });
    expect(health.statusCode).toBe(200);
  });
});
