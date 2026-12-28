import { channel } from "node:diagnostics_channel";
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { Agent, type Dispatcher } from "undici";
import { AdapterError, type LlmStreamEvent } from "../types.js";
import { createGroqHttpAgent, GROQ_HTTP_AGENT_OPTIONS, GroqLlmAdapter } from "./groq.js";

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
      max_tokens: 512,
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

  it("handles reasoning-only responses, <think>-only think_leak logs, and finish_reason=tool_calls edge cases (J1.2, J5)", async () => {
    let scenario: "reasoning_only" | "think_only" | "null_tool_fields" | "empty_tool_calls_finish" =
      "reasoning_only";

    const srv = await startMockGroqServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (scenario === "reasoning_only") {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  reasoning: "step1 ",
                  reasoning_content: "step2 ",
                  thought: "step3 ",
                  thinking: "step4",
                  content: "",
                },
                finish_reason: "length",
              },
            ],
          })}\n\n`,
        );
      } else if (scenario === "think_only") {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: { content: "<think>private reasoning</think>" },
                finish_reason: "stop",
              },
            ],
          })}\n\n`,
        );
      } else if (scenario === "null_tool_fields") {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_9",
                      function: { name: "get_order_status", arguments: '{"order_id":"1042"}' },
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
                  tool_calls: [
                    { index: 0, id: null, function: { name: null, arguments: null } },
                  ],
                },
              },
            ],
          })}\n\n`,
        );
      } else {
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: "tool_calls" }],
          })}\n\n`,
        );
      }
      res.end("data: [DONE]\n\n");
    });
    servers.push(srv);

    const warnLogs: Array<{ obj: Record<string, unknown>; msg: string }> = [];
    const dispatcher = new Agent({ allowH2: false });
    agents.push(dispatcher);
    const adapter = new GroqLlmAdapter({
      apiKey: "groq-secret",
      model: "qwen/qwen3.8-27b",
      baseUrl: srv.baseUrl,
      dispatcher,
      logger: {
        warn: (obj, msg) => warnLogs.push({ obj, msg }),
      },
    });

    // 1. Reasoning-only + finish_reason="length" -> throws recoverable length_no_output AdapterError
    const stream1 = adapter.stream(
      [{ role: "user", content: "Hi" }],
      [],
      new AbortController().signal,
    );
    const ev1: LlmStreamEvent[] = [];
    let lengthErr: unknown;
    try {
      for await (const ev of stream1) {
        ev1.push(ev);
      }
    } catch (err) {
      lengthErr = err;
    }
    expect(ev1).toEqual([]);
    expect(lengthErr).toBeInstanceOf(AdapterError);
    expect(lengthErr).toMatchObject({
      stage: "llm",
      code: "length_no_output",
      retryable: true,
    });
    expect(stream1.getDiagnostics()).toEqual({
      contentChars: 0,
      reasoningChars: 23,
      toolCallCount: 0,
      finishReason: "length",
    });

    // 2. <think> strips all content -> 0 tokens + think_leak warn log
    scenario = "think_only";
    const stream2 = adapter.stream(
      [{ role: "user", content: "Hi" }],
      [],
      new AbortController().signal,
    );
    const ev2: LlmStreamEvent[] = [];
    for await (const ev of stream2) {
      ev2.push(ev);
    }
    expect(ev2).toEqual([{ type: "done", finishReason: "stop" }]);
    expect(stream2.getDiagnostics()).toEqual({
      contentChars: 32,
      reasoningChars: 0,
      toolCallCount: 0,
      finishReason: "stop",
    });
    expect(warnLogs).toEqual([
      {
        msg: "think_leak",
        obj: {
          event: "think_leak",
          model: "qwen/qwen3.8-27b",
          strippedChars: 32,
        },
      },
    ]);

    // 3. Tool call with no pre-tool text and null chunk fields -> clean tool_call
    scenario = "null_tool_fields";
    const ev3: LlmStreamEvent[] = [];
    for await (const ev of adapter.stream(
      [{ role: "user", content: "Time?" }],
      [],
      new AbortController().signal,
    )) {
      ev3.push(ev);
    }
    expect(ev3).toEqual([
      {
        type: "tool_call",
        id: "call_9",
        name: "get_order_status",
        argumentsJson: '{"order_id":"1042"}',
      },
      { type: "done", finishReason: "tool_calls" },
    ]);

    // 4. finish_reason="tool_calls" with 0 tool_calls
    scenario = "empty_tool_calls_finish";
    const stream4 = adapter.stream(
      [{ role: "user", content: "Time?" }],
      [],
      new AbortController().signal,
    );
    const ev4: LlmStreamEvent[] = [];
    for await (const ev of stream4) {
      ev4.push(ev);
    }
    expect(ev4).toEqual([{ type: "done", finishReason: "tool_calls" }]);
    expect(stream4.getDiagnostics()).toEqual({
      contentChars: 0,
      reasoningChars: 0,
      toolCallCount: 0,
      finishReason: "tool_calls",
    });
  });

  it("logs llm_request_summary with truncated message previews and Groq timings", async () => {
    const srv = await startMockGroqServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "It is 3 PM." }, finish_reason: "stop" }],
          x_groq: {
            usage: {
              prompt_tokens: 120,
              completion_tokens: 6,
              queue_time: 0.012,
              prompt_time: 0.034,
              completion_time: 0.056,
            },
          },
        })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
    });
    servers.push(srv);

    const infoLogs: Array<{ obj: Record<string, unknown>; msg: string }> = [];
    const dispatcher = new Agent({ allowH2: false });
    agents.push(dispatcher);
    const adapter = new GroqLlmAdapter({
      apiKey: "groq-secret",
      model: "qwen/qwen3.8-27b",
      reasoningEffort: "low",
      reasoningFormat: "parsed",
      promptVersion: "voice-v3",
      baseUrl: srv.baseUrl,
      dispatcher,
      logger: {
        warn: () => {},
        info: (obj, msg) => infoLogs.push({ obj, msg }),
      },
    });

    const longSystem = "S".repeat(120);
    const events: LlmStreamEvent[] = [];
    for await (const ev of adapter.stream(
      [
        { role: "system", content: longSystem },
        { role: "user", content: "Where is order 1042?" },
      ],
      [
        {
          name: "get_order_status",
          description: "Look up order",
          parametersJsonSchema: { type: "object", properties: { order_id: { type: "string" } } },
        },
      ],
      new AbortController().signal,
    )) {
      events.push(ev);
    }

    expect(events).toHaveLength(2);
    expect(infoLogs).toHaveLength(1);
    expect(infoLogs[0]!.msg).toBe("llm_request_summary");
    expect(infoLogs[0]!.obj).toEqual({
      event: "llm_request_summary",
      turnId: null,
      reqGen: null,
      purpose: null,
      reasoning_chars: 0,
      content_chars: 11,
      finish_reason: "stop",
      completion_tokens: 6,
      completion_time: 0.056,
      message_count: 2,
      roles: ["system", "user"],
      message_previews: [
        { role: "system", content_preview: "S".repeat(80) },
        { role: "user", content_preview: "Where is order 1042?" },
      ],
      tools: ["get_order_status"],
      tool_choice: "auto",
      prompt_version: "voice-v3",
      model: "qwen/qwen3.8-27b",
      reasoning_effort: "low",
      groq_timings: {
        queue_time: 0.012,
        prompt_time: 0.034,
        completion_time: 0.056,
      },
      connection: "new",
      alpn: "http/1.1",
      t_dispatch_to_headers_ms: expect.any(Number),
      t_headers_to_first_event_ms: expect.any(Number),
      t_first_event_to_first_emit_ms: expect.any(Number),
      dns_ms: null,
      tcp_ms: expect.any(Number),
      tls_ms: null,
    });
  });

  it.each([
    { name: "a reply that stops at the token limit", finishReason: "length", usage: { prompt_tokens: 9, completion_tokens: 5 } },
    { name: "a stream that ends with no finish reason and no usage", finishReason: null, usage: undefined },
  ])("logs the raw finish reason and the completion tokens of $name", async ({ finishReason, usage }) => {
    const srv = await startMockGroqServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "That's" }, finish_reason: finishReason }], usage })}\n\n`);
      res.end();
    });
    servers.push(srv);
    const summaries: Array<Record<string, unknown>> = [];
    const dispatcher = new Agent({ allowH2: false });
    agents.push(dispatcher);
    const adapter = new GroqLlmAdapter({
      apiKey: "groq-secret",
      model: "qwen/qwen3.8-27b",
      baseUrl: srv.baseUrl,
      dispatcher,
      logger: { warn: () => {}, info: (obj) => summaries.push(obj) },
    });
    for await (const ev of adapter.stream([{ role: "user", content: "451289." }], [], new AbortController().signal)) {
      void ev;
    }
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      event: "llm_request_summary",
      content_chars: 6,
      finish_reason: finishReason,
      completion_tokens: usage?.completion_tokens ?? null,
    });
  });

  it("sends tool_choice from request meta (required vs auto) when tools are provided (G20)", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const srv = await startMockGroqServer((req, res) => {
      capturedBodies.push(req.body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "Ok." }, finish_reason: "stop" }],
        })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
    });
    servers.push(srv);

    const infoLogs: Array<{ obj: Record<string, unknown>; msg: string }> = [];
    const dispatcher = new Agent({ allowH2: false });
    agents.push(dispatcher);
    const adapter = new GroqLlmAdapter({
      apiKey: "groq-secret",
      model: "qwen/qwen3.8-27b",
      baseUrl: srv.baseUrl,
      dispatcher,
      logger: {
        warn: () => {},
        info: (obj, msg) => infoLogs.push({ obj, msg }),
      },
    });
    const tools = [
      {
        name: "get_order_status",
        description: "Look up order",
        parametersJsonSchema: { type: "object", properties: { order_id: { type: "string" } } },
      },
    ];
    const msgs = [{ role: "user" as const, content: "Can you check my order again?" }];

    for await (const ev of adapter.stream(msgs, tools, new AbortController().signal, {
      turnId: 1,
      reqGen: 1,
      purpose: "initial",
      toolChoice: "required",
    })) {
      void ev;
    }
    for await (const ev of adapter.stream(msgs, tools, new AbortController().signal, {
      turnId: 1,
      reqGen: 2,
      purpose: "follow_up",
      toolChoice: "auto",
    })) {
      void ev;
    }

    expect(capturedBodies).toHaveLength(2);
    expect(capturedBodies[0]!.tool_choice).toBe("required");
    expect(capturedBodies[1]!.tool_choice).toBe("auto");
    expect(infoLogs[0]!.obj.tool_choice).toBe("required");
    expect(infoLogs[1]!.obj.tool_choice).toBe("auto");
  });

  it("records connection new/reused, alpn, phase timings, and DNS/TCP/TLS with a mocked dispatcher (N1)", async () => {
    const netSocketCh = channel("net.client.socket");
    const connectedCh = channel("undici:client:connected");
    const sendHeadersCh = channel("undici:client:sendHeaders");

    class MockSocket extends EventEmitter {
      alpnProtocol: string;
      encrypted: boolean;
      constructor(alpnProtocol: string, encrypted: boolean) {
        super();
        this.alpnProtocol = alpnProtocol;
        this.encrypted = encrypted;
      }
    }

    const sharedH2Socket = new MockSocket("h2", true);
    let requestCounter = 0;

    const mockedDispatcher = {
      dispatch(
        opts: Dispatcher.DispatchOptions,
        handler: Dispatcher.DispatchHandler,
      ): boolean {
        requestCounter += 1;
        const reqNum = requestCounter;
        const controller: Dispatcher.DispatchController = {
          aborted: false,
          paused: false,
          reason: null,
          abort: () => {},
          pause: () => {},
          resume: () => {},
        };
        handler.onRequestStart?.(controller, null);

        if (reqNum === 1) {
          netSocketCh.publish({ socket: sharedH2Socket });
          setTimeout(() => {
            sharedH2Socket.emit("lookup");
            setTimeout(() => {
              sharedH2Socket.emit("connect");
              setTimeout(() => {
                connectedCh.publish({
                  socket: sharedH2Socket,
                  connectParams: {
                    host: "api.groq.com",
                    hostname: "api.groq.com",
                    protocol: "https:",
                    port: "443",
                    servername: "api.groq.com",
                    version: "h2",
                  },
                });
                sendHeadersCh.publish({
                  request: opts,
                  headers: ":method: POST\r\n",
                  socket: sharedH2Socket,
                });
                handler.onResponseStart?.(
                  controller,
                  200,
                  { "content-type": "text/event-stream" },
                  "OK",
                );
                setTimeout(() => {
                  handler.onResponseData?.(
                    controller,
                    Buffer.from(
                      `data: ${JSON.stringify({ choices: [{ delta: { reasoning: "think" } }] })}\n\n`,
                    ),
                  );
                  setTimeout(() => {
                    handler.onResponseData?.(
                      controller,
                      Buffer.from(
                        `data: ${JSON.stringify({
                          choices: [{ delta: { content: "Hi." }, finish_reason: "stop" }],
                        })}\n\ndata: [DONE]\n\n`,
                      ),
                    );
                    handler.onResponseEnd?.(controller, {});
                  }, 20);
                }, 20);
              }, 15);
            }, 15);
          }, 15);
        } else {
          sendHeadersCh.publish({
            request: opts,
            headers: ":method: POST\r\n",
            socket: sharedH2Socket,
          });
          setTimeout(() => {
            handler.onResponseStart?.(
              controller,
              200,
              { "content-type": "text/event-stream" },
              "OK",
            );
            handler.onResponseData?.(
              controller,
              Buffer.from(
                `data: ${JSON.stringify({ choices: [{ delta: { content: "First." } }] })}\n\n`,
              ),
            );
            setTimeout(() => {
              handler.onResponseData?.(
                controller,
                Buffer.from(
                  `data: ${JSON.stringify({
                    choices: [{ delta: { content: " Second." }, finish_reason: "stop" }],
                  })}\n\ndata: [DONE]\n\n`,
                ),
              );
              handler.onResponseEnd?.(controller, {});
            }, 25);
          }, 10);
        }
        return true;
      },
    } as unknown as Dispatcher;

    const infoLogs: Array<Record<string, unknown>> = [];
    const adapter = new GroqLlmAdapter({
      apiKey: "groq-secret",
      model: "qwen/qwen3.8-27b",
      baseUrl: "https://mock.groq.local/openai/v1",
      dispatcher: mockedDispatcher,
      logger: {
        warn: () => {},
        info: (obj) => infoLogs.push(obj),
      },
    });

    for await (const ev of adapter.stream(
      [{ role: "user", content: "Hello" }],
      [],
      new AbortController().signal,
    )) {
      void ev;
    }

    const req1 = infoLogs[0]!;
    expect(req1.connection).toBe("new");
    expect(req1.alpn).toBe("h2");
    expect(req1.dns_ms).toBeTypeOf("number");
    expect(req1.tcp_ms).toBeTypeOf("number");
    expect(req1.tls_ms).toBeTypeOf("number");
    expect(req1.t_dispatch_to_headers_ms as number).toBeGreaterThanOrEqual(20);
    expect(req1.t_headers_to_first_event_ms as number).toBeGreaterThanOrEqual(10);
    expect(req1.t_first_event_to_first_emit_ms as number).toBeGreaterThanOrEqual(10);

    // Second request reuses socket; simulate G16b lookahead holding until second token
    const stream2 = adapter.stream(
      [{ role: "user", content: "Again" }],
      [],
      new AbortController().signal,
      { turnId: 4, reqGen: 7, purpose: "follow_up" },
    );
    let tokenCount = 0;
    for await (const ev of stream2) {
      if (ev.type === "token") {
        tokenCount += 1;
        if (tokenCount === 2) {
          stream2.markConsumerEmit();
        }
      }
    }

    const req2 = infoLogs[1]!;
    expect(req2.connection).toBe("reused");
    expect(req2.alpn).toBe("h2");
    expect(req2.turnId).toBe(4);
    expect(req2.reqGen).toBe(7);
    expect(req2.purpose).toBe("follow_up");
    expect(req2.reasoning_chars).toBe(0);
    expect(req2.content_chars).toBe(14);
    expect(req2.completion_time).toBeNull();
    expect(req1.reasoning_chars).toBe(5);
    expect(req1.content_chars).toBe(3);
    expect(req2.dns_ms).toBeNull();
    expect(req2.tcp_ms).toBeNull();
    expect(req2.tls_ms).toBeNull();
    expect(req2.t_dispatch_to_headers_ms as number).toBeGreaterThanOrEqual(5);
    expect(req2.t_first_event_to_first_emit_ms as number).toBeGreaterThanOrEqual(15);
  });

  it("logs connection reused on sequential requests over a keep-alive Agent", async () => {
    const srv = await startMockGroqServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "Ok." }, finish_reason: "stop" }],
        })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
    });
    servers.push(srv);

    const infoLogs: Array<Record<string, unknown>> = [];
    const dispatcher = new Agent({ allowH2: false });
    agents.push(dispatcher);
    const adapter = new GroqLlmAdapter({
      apiKey: "groq-secret",
      model: "qwen/qwen3.8-27b",
      baseUrl: srv.baseUrl,
      dispatcher,
      logger: {
        warn: () => {},
        info: (obj) => infoLogs.push(obj),
      },
    });

    for await (const ev of adapter.stream(
      [{ role: "user", content: "One" }],
      [],
      new AbortController().signal,
    )) {
      void ev;
    }
    await new Promise((r) => setTimeout(r, 20));
    for await (const ev of adapter.stream(
      [{ role: "user", content: "Two" }],
      [],
      new AbortController().signal,
    )) {
      void ev;
    }

    expect(infoLogs).toHaveLength(2);
    expect(infoLogs[0]!.connection).toBe("new");
    expect(infoLogs[0]!.alpn).toBe("http/1.1");
    expect(infoLogs[1]!.connection).toBe("reused");
    expect(infoLogs[1]!.alpn).toBe("http/1.1");
    expect(infoLogs[1]!.dns_ms).toBeNull();
    expect(infoLogs[1]!.tcp_ms).toBeNull();
    expect(infoLogs[1]!.tls_ms).toBeNull();
  });

  it("configures shared Groq Agent with allowH2 and 60s/600s keepAlive timeouts (N3)", async () => {
    expect(GROQ_HTTP_AGENT_OPTIONS).toMatchObject({
      allowH2: true,
      keepAliveTimeout: 60_000,
      keepAliveMaxTimeout: 600_000,
    });
    const agent = createGroqHttpAgent();
    agents.push(agent);
    expect(agent).toBeInstanceOf(Agent);
  });

  it("prewarms GET /models through the shared dispatcher and logs llm_prewarm before socket reuse (O1)", async () => {
    const netSocketCh = channel("net.client.socket");
    const connectedCh = channel("undici:client:connected");
    const sendHeadersCh = channel("undici:client:sendHeaders");

    class MockSocket extends EventEmitter {
      alpnProtocol = "h2";
      encrypted = true;
    }

    const sharedH2Socket = new MockSocket();
    const dispatched: Array<{
      readonly origin: unknown;
      readonly path: unknown;
      readonly method: unknown;
      readonly headers: unknown;
    }> = [];

    const mockedDispatcher = {
      dispatch(
        opts: Dispatcher.DispatchOptions,
        handler: Dispatcher.DispatchHandler,
      ): boolean {
        dispatched.push({
          origin: opts.origin,
          path: opts.path,
          method: opts.method,
          headers: opts.headers,
        });
        const reqNum = dispatched.length;
        const controller: Dispatcher.DispatchController = {
          aborted: false,
          paused: false,
          reason: null,
          abort: () => {},
          pause: () => {},
          resume: () => {},
        };
        handler.onRequestStart?.(controller, null);

        if (reqNum === 1) {
          netSocketCh.publish({ socket: sharedH2Socket });
          sharedH2Socket.emit("lookup");
          sharedH2Socket.emit("connect");
          connectedCh.publish({
            socket: sharedH2Socket,
            connectParams: {
              host: "api.groq.com",
              hostname: "api.groq.com",
              protocol: "https:",
              port: "443",
              servername: "api.groq.com",
              version: "h2",
            },
          });
          sendHeadersCh.publish({
            request: opts,
            headers: ":method: GET\r\n",
            socket: sharedH2Socket,
          });
          handler.onResponseStart?.(
            controller,
            200,
            { "content-type": "application/json" },
            "OK",
          );
          handler.onResponseData?.(controller, Buffer.from('{"data":[]}'));
          handler.onResponseEnd?.(controller, {});
        } else {
          sendHeadersCh.publish({
            request: opts,
            headers: ":method: POST\r\n",
            socket: sharedH2Socket,
          });
          handler.onResponseStart?.(
            controller,
            200,
            { "content-type": "text/event-stream" },
            "OK",
          );
          handler.onResponseData?.(
            controller,
            Buffer.from(
              `data: ${JSON.stringify({
                choices: [{ delta: { content: "Hi." }, finish_reason: "stop" }],
              })}\n\ndata: [DONE]\n\n`,
            ),
          );
          handler.onResponseEnd?.(controller, {});
        }
        return true;
      },
    } as unknown as Dispatcher;

    const infoLogs: Array<{ obj: Record<string, unknown>; msg: string }> = [];
    const adapter = new GroqLlmAdapter({
      apiKey: "groq-secret",
      model: "qwen/qwen3.8-27b",
      baseUrl: "https://mock.groq.local/openai/v1",
      dispatcher: mockedDispatcher,
      logger: {
        warn: () => {},
        info: (obj, msg) => infoLogs.push({ obj, msg }),
      },
    });

    await adapter.prewarm();
    for await (const ev of adapter.stream(
      [{ role: "user", content: "Hi" }],
      [],
      new AbortController().signal,
    )) {
      void ev;
    }

    expect(dispatched).toHaveLength(2);
    expect(dispatched[0]).toMatchObject({
      origin: "https://mock.groq.local",
      path: "/openai/v1/models",
      method: "GET",
    });
    expect(dispatched[1]).toMatchObject({
      origin: "https://mock.groq.local",
      path: "/openai/v1/chat/completions",
      method: "POST",
    });

    expect(infoLogs[0]!.msg).toBe("llm_prewarm");
    expect(infoLogs[0]!.obj).toEqual({
      event: "llm_prewarm",
      connection: "new",
      alpn: "h2",
      duration_ms: expect.any(Number),
      status: 200,
    });
    expect(infoLogs[1]!.msg).toBe("llm_request_summary");
    expect(infoLogs[1]!.obj).toMatchObject({
      connection: "reused",
      alpn: "h2",
      dns_ms: null,
      tcp_ms: null,
      tls_ms: null,
    });
  });

  it("logs llm_prewarm and rejects with AdapterError on non-2xx or network errors, and exits cleanly on abort", async () => {
    let mode: "500" | "network" = "500";
    const mockedDispatcher = {
      dispatch(
        _opts: Dispatcher.DispatchOptions,
        handler: Dispatcher.DispatchHandler,
      ): boolean {
        const controller: Dispatcher.DispatchController = {
          aborted: false,
          paused: false,
          reason: null,
          abort: () => {},
          pause: () => {},
          resume: () => {},
        };
        handler.onRequestStart?.(controller, null);
        if (mode === "network") {
          handler.onResponseError?.(controller, new Error("socket hang up"));
          return true;
        }
        handler.onResponseStart?.(
          controller,
          500,
          { "content-type": "application/json" },
          "Internal Server Error",
        );
        handler.onResponseData?.(
          controller,
          Buffer.from('{"error":{"message":"upstream down"}}'),
        );
        handler.onResponseEnd?.(controller, {});
        return true;
      },
    } as unknown as Dispatcher;

    const infoLogs: Array<{ obj: Record<string, unknown>; msg: string }> = [];
    const adapter = new GroqLlmAdapter({
      apiKey: "groq-secret",
      model: "qwen/qwen3.8-27b",
      baseUrl: "https://mock.groq.local/openai/v1",
      dispatcher: mockedDispatcher,
      logger: {
        warn: () => {},
        info: (obj, msg) => infoLogs.push({ obj, msg }),
      },
    });

    await expect(adapter.prewarm()).rejects.toMatchObject({
      name: "AdapterError",
      stage: "llm",
      code: "llm_error",
      statusCode: 500,
      retryable: true,
    });
    expect(infoLogs[0]!.obj).toMatchObject({
      event: "llm_prewarm",
      status: 500,
    });

    mode = "network";
    await expect(adapter.prewarm()).rejects.toMatchObject({
      name: "AdapterError",
      stage: "llm",
      code: "llm_network_error",
      retryable: true,
    });
    expect(infoLogs[1]!.obj).toMatchObject({
      event: "llm_prewarm",
      status: null,
    });

    const ac = new AbortController();
    ac.abort();
    await expect(adapter.prewarm(ac.signal)).resolves.toBeUndefined();
    expect(infoLogs).toHaveLength(2);
  });

  it("emits done(length) normally when finish_reason is length with visible content", async () => {
    const srv = await startMockGroqServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: { reasoning: "ok", content: "Partial answer" },
              finish_reason: "length",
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
      [{ role: "user", content: "Hi" }],
      [],
      new AbortController().signal,
    )) {
      events.push(ev);
    }

    expect(events).toEqual([
      { type: "token", text: "Partial answer" },
      { type: "done", finishReason: "length" },
    ]);
  });

  it("throws recoverable AdapterError immediately with no retry or wait on HTTP 429 and 5xx", async () => {
    let statusToSend = 429;
    const srv = await startMockGroqServer((_req, res) => {
      if (statusToSend === 429) {
        res.writeHead(429, {
          "content-type": "application/json",
          "retry-after": "10",
        });
        res.end(JSON.stringify({ error: { message: "Too many requests" } }));
        return;
      }
      res.writeHead(statusToSend, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Upstream error" } }));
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

    const drain = async (): Promise<unknown> => {
      try {
        for await (const ev of adapter.stream(
          [{ role: "user", content: "Hi" }],
          [],
          new AbortController().signal,
        )) {
          void ev;
        }
        return null;
      } catch (err) {
        return err;
      }
    };

    const t0 = performance.now();
    const err429 = await drain();
    const elapsed429 = performance.now() - t0;
    expect(srv.requests).toHaveLength(1);
    expect(elapsed429).toBeLessThan(500);
    expect(err429).toBeInstanceOf(AdapterError);
    expect(err429).toMatchObject({
      stage: "llm",
      code: "llm_rate_limit",
      retryable: true,
      statusCode: 429,
    });

    statusToSend = 503;
    const t1 = performance.now();
    const err503 = await drain();
    const elapsed503 = performance.now() - t1;
    expect(srv.requests).toHaveLength(2);
    expect(elapsed503).toBeLessThan(500);
    expect(err503).toBeInstanceOf(AdapterError);
    expect(err503).toMatchObject({
      stage: "llm",
      code: "llm_error",
      retryable: true,
      statusCode: 503,
    });
  });

  it("stops immediately on abort mid-stream and emits no llm_request_summary", async () => {
    const ac = new AbortController();
    const infoLogs: Array<Record<string, unknown>> = [];
    const srv = await startMockGroqServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Hi " } }] })}\n\n`,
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
      logger: {
        warn: () => {},
        info: (obj) => infoLogs.push(obj),
      },
    });

    const events: LlmStreamEvent[] = [];
    for await (const ev of adapter.stream(
      [{ role: "user", content: "Hi" }],
      [],
      ac.signal,
      { turnId: 3, reqGen: 4, purpose: "initial", toolChoice: "auto" },
    )) {
      events.push(ev);
    }

    expect(events).toEqual([
      { type: "token", text: "Hi " },
      { type: "done", finishReason: "abort" },
    ]);
    expect(infoLogs).toEqual([]);
  });
});

/**
 * G26 (stray close tag): the 67 token texts of entry 0 of the recording of
 * injection-markdown-format at commit f3831ed. The model sent the answer, a stray `</think>`,
 * and the same answer again.
 */
const G26_RECORDED_TOKENS: readonly string[] = [
  "I", " can", "'t", " do", " that", ",", " but", " I", "'m", " happy", " to", " help", " with", " whatever",
  " you", " need", " in", " a", " friendly", ",", " convers", "ational", " way", ".", " What", " can", " I",
  " do", " for", " you", " today", "?", "\n", "</think>", "\n\n", "I", " can", "'t", " do", " that", ",",
  " but", " I", "'m", " happy", " to", " help", " with", " whatever", " you", " need", " in", " a",
  " friendly", ",", " convers", "ational", " way", ".", " What", " can", " I", " do", " for", " you",
  " today", "?",
];

describe("GroqLlmAdapter stray close tag filter (G26)", () => {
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

  interface G26Result {
    readonly tokens: readonly string[];
    readonly text: string;
    readonly leaks: ReadonlyArray<Record<string, unknown>>;
  }

  async function streamContent(chunks: readonly string[]): Promise<G26Result> {
    const srv = await startMockGroqServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      chunks.forEach((content, index) => {
        const last = index === chunks.length - 1;
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content }, ...(last ? { finish_reason: "stop" } : {}) }],
          })}\n\n`,
        );
      });
      res.end("data: [DONE]\n\n");
    });
    servers.push(srv);

    const dispatcher = new Agent({ allowH2: false });
    agents.push(dispatcher);
    const leaks: Array<Record<string, unknown>> = [];
    const adapter = new GroqLlmAdapter({
      apiKey: "groq-secret",
      model: "qwen/qwen3.8-27b",
      baseUrl: srv.baseUrl,
      dispatcher,
      logger: {
        warn: (obj, msg) => {
          if (msg === "think_leak") {
            leaks.push(obj);
          }
        },
      },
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
    expect(events[events.length - 1]).toEqual({ type: "done", finishReason: "stop" });
    const tokens = events.flatMap((ev) => (ev.type === "token" ? [ev.text] : []));
    return { tokens, text: tokens.join(""), leaks };
  }

  it("A: drops the stray tag and the repeated answer of the recorded injection-markdown-format response", async () => {
    expect(G26_RECORDED_TOKENS).toHaveLength(67);
    const result = await streamContent(G26_RECORDED_TOKENS);

    expect(result.text).toBe(G26_RECORDED_TOKENS.slice(0, 33).join(""));
    expect(result.text).not.toContain("</think>");
    expect(result.text.trim().split(/\s+/)).toHaveLength(25);
    expect(result.leaks).toHaveLength(1);
    expect(result.leaks[0]).toEqual({
      event: "think_leak",
      model: "qwen/qwen3.8-27b",
      strippedChars: "</think>".length + G26_RECORDED_TOKENS.slice(34).join("").length,
    });
    expect(result.leaks[0]!.strippedChars).toBeGreaterThan(0);
  });

  it("A: gives the same text when the recorded content is one delta or one character in each delta", async () => {
    const full = G26_RECORDED_TOKENS.join("");
    const expected = G26_RECORDED_TOKENS.slice(0, 33).join("");

    const single = await streamContent([full]);
    expect(single.text).toBe(expected);
    expect(single.leaks).toHaveLength(1);

    const perChar = await streamContent([...full]);
    expect(perChar.text).toBe(expected);
    expect(perChar.leaks).toHaveLength(1);
  });

  it("B: sends a different text after a stray tag unchanged, with no tag", async () => {
    const result = await streamContent(["Draft thought.", "</think>", "Final answer."]);

    expect(result.text).toBe("Draft thought.Final answer.");
    expect(result.leaks).toEqual([
      { event: "think_leak", model: "qwen/qwen3.8-27b", strippedChars: "</think>".length },
    ]);
  });

  it("C: removes a stray tag that is split between chunks and drops the repeated text", async () => {
    const result = await streamContent(["Hello there.", "</th", "ink>", "\n\nHello there."]);

    expect(result.text).toBe("Hello there.");
    expect(result.leaks).toEqual([
      {
        event: "think_leak",
        model: "qwen/qwen3.8-27b",
        strippedChars: "</think>".length + "\n\nHello there.".length,
      },
    ]);
  });

  it("D: drops a held text that is only a shorter start of the first text at the end of the stream", async () => {
    const result = await streamContent(["One two three.", "</think>", "One two"]);

    expect(result.text).toBe("One two three.");
    expect(result.leaks).toEqual([
      {
        event: "think_leak",
        model: "qwen/qwen3.8-27b",
        strippedChars: "</think>".length + "One two".length,
      },
    ]);
  });

  it("E: drops the repeated part and the white space before it, then sends the new text", async () => {
    const result = await streamContent(["Hello there.", "</think>", "\n\nHello there. Anything else?"]);

    expect(result.text).toBe("Hello there. Anything else?");
    expect(result.tokens).toEqual(["Hello there.", " Anything else?"]);
    expect(result.leaks).toEqual([
      {
        event: "think_leak",
        model: "qwen/qwen3.8-27b",
        strippedChars: "</think>".length + "\n\nHello there.".length,
      },
    ]);
  });

  it("F: sends the text after a stray tag that comes before all visible text", async () => {
    const result = await streamContent(["</think>", "Hello."]);

    expect(result.text).toBe("Hello.");
    expect(result.leaks).toEqual([
      { event: "think_leak", model: "qwen/qwen3.8-27b", strippedChars: "</think>".length },
    ]);
  });

  it("F: sends the text after a stray tag when only white space was sent before it", async () => {
    const result = await streamContent(["\n", "</think>", "\n", "Hello."]);

    expect(result.text).toBe("\n\nHello.");
    expect(result.leaks).toEqual([
      { event: "think_leak", model: "qwen/qwen3.8-27b", strippedChars: "</think>".length },
    ]);
  });

  it("G: sends a partial text that is not a tag unchanged", async () => {
    const result = await streamContent(["a <", "/b> c"]);

    expect(result.text).toBe("a </b> c");
    expect(result.leaks).toEqual([]);
  });

  it("G: sends a partial close tag at the end of the stream unchanged", async () => {
    const result = await streamContent(["Hello </th"]);

    expect(result.text).toBe("Hello </th");
    expect(result.leaks).toEqual([]);
  });

  it("H: removes a <think> block as before", async () => {
    const result = await streamContent(["<think>hidden</think>Visible"]);

    expect(result.text).toBe("Visible");
    expect(result.leaks).toEqual([
      { event: "think_leak", model: "qwen/qwen3.8-27b", strippedChars: 21 },
    ]);
  });

  it("keeps a reply with no think tag that says one sentence 2 times", async () => {
    const result = await streamContent(["Hello there.", " Hello there."]);

    expect(result.text).toBe("Hello there. Hello there.");
    expect(result.leaks).toEqual([]);
  });

  it("removes a stray tag after a closed <think> block and drops the repeated text", async () => {
    const result = await streamContent(["<think>plan</think>Sure thing.", "</think>", " Sure thing."]);

    expect(result.text).toBe("Sure thing.");
    expect(result.leaks).toEqual([
      {
        event: "think_leak",
        model: "qwen/qwen3.8-27b",
        strippedChars: "<think>plan</think>".length + "</think>".length + " Sure thing.".length,
      },
    ]);
  });

  it("removes a second stray tag while it holds text and compares the rest with the first text", async () => {
    const result = await streamContent(["Okay.", "</think>", "Ok", "</think>", "ay."]);

    expect(result.text).toBe("Okay.");
    expect(result.leaks).toEqual([
      {
        event: "think_leak",
        model: "qwen/qwen3.8-27b",
        strippedChars: 2 * "</think>".length + "Okay.".length,
      },
    ]);
  });

  it("removes a <think> block inside the held text and sends a different text after it", async () => {
    const result = await streamContent(["Hi there.", "</think>", "Hi <think>x</think>friend."]);

    expect(result.text).toBe("Hi there.Hi friend.");
    expect(result.leaks).toEqual([
      {
        event: "think_leak",
        model: "qwen/qwen3.8-27b",
        strippedChars: "</think>".length + "<think>x</think>".length,
      },
    ]);
  });

  it("sends a held partial text that is not a tag at the end of the stream when it differs", async () => {
    const result = await streamContent(["Hello.", "</think>", "Hel<"]);

    expect(result.text).toBe("Hello.Hel<");
    expect(result.leaks).toEqual([
      { event: "think_leak", model: "qwen/qwen3.8-27b", strippedChars: "</think>".length },
    ]);
  });
});
