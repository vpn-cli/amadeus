import { createServer, type IncomingMessage, type Server } from "node:http";
import { FakeLlmAdapter, type ScriptedLlmResponse } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import type { LlmAdapter, LlmMessage } from "@amadeus/server/src/adapters/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { reply } from "../report/testing.js";
import type { Scenario } from "../scenario.js";
import { runFinetuneCli } from "./cli.js";
import {
  evalPrompt,
  evalSystemPrompt,
  formatPromptEval,
  measuredAdapter,
  probeToolCalls,
  type RequestMeasure,
} from "./eval.js";
import type { FinetuneIo } from "./io.js";
import { createDataRunAdapter } from "./live-adapters.js";
import { STUDENT_SYSTEM_PROMPT } from "./student-prompt.js";
import { call } from "./testing.js";

type Handler = (messages: readonly LlmMessage[]) => ScriptedLlmResponse;

function scripted(handler: Handler): FakeLlmAdapter {
  return new FakeLlmAdapter({
    scheduler: { schedule: () => () => {} },
    defaultLatencyMs: 0,
    model: "local-test",
    handler: (messages) => handler(messages),
  });
}

const scenario: Scenario = {
  version: 1,
  id: "test-two-cases",
  title: "Two tool cases and one other turn",
  tags: ["test"],
  orders: { "7301": { status: "in_transit", item: "Desk Lamp", carrier: "BlueDart", eta: "Friday" } },
  tools: { helpSearch: true, actionTool: true },
  turns: [
    { user: "Where is order 7301?", checks: [{ type: "tool_call", name: "get_order_status", args: { order_id: "7301" } }] },
    { user: "Thank you for that.", checks: [{ type: "max_words", value: 1 }] },
    { user: "How long can I return it?", checks: [{ type: "tool_call", name: "search_help" }] },
  ],
};

/** Calls the order tool one time, and never calls the help tool. */
const agent: Handler = (messages) =>
  messages.at(-1)?.role === "user" && (messages.at(-1)?.content ?? "").includes("order ")
    ? call("get_order_status", { order_id: "7301" })
    : reply("It arrives on Friday.");

let server: Server | null = null;
afterEach(async () => {
  const open = server;
  server = null;
  if (open !== null) await new Promise((resolve) => open.close(resolve));
});

describe("probeToolCalls", () => {
  it("accepts a structured tool call", async () => {
    expect(await probeToolCalls(scripted(agent))).toBeNull();
  });

  it("gives one line about the chat template when the call is only text", async () => {
    const problem = await probeToolCalls(scripted(() => reply('<tool_call>\n{"name":"get_order_status"}')));
    expect(problem).toContain("no structured tool call, so its chat template is probably wrong");
    expect(problem).not.toContain("\n");
  });

  it("gives the error of a request that failed", async () => {
    const adapter: LlmAdapter = {
      name: "local",
      model: "m",
      stream: () => {
        throw new Error("connect refused");
      },
    };
    expect(await probeToolCalls(adapter)).toBe("The probe request failed: connect refused");
  });
});

describe("evalPrompt", () => {
  it.each(["full", "student"] as const)("counts only the tool-call cases, with the %s prompt", async (prompt) => {
    let clock = 0;
    let nonce = 0;
    const adapter = scripted(agent);
    const result = await evalPrompt({
      adapter,
      scenarios: [scenario, { ...scenario, id: "no-case", turns: scenario.turns.slice(1, 2) }],
      prompt,
      coldRuns: 3,
      nonce: () => `n${(nonce += 1)}`,
      now: () => (clock += 10),
      pacing: "virtual",
    });
    expect(result.passed).toBe(1);
    expect(result.cases).toBe(2);
    expect(result.failures).toEqual([expect.stringContaining("test-two-cases turn 3: No call to search_help.")]);
    expect(result.coldFirstToken).toEqual({ n: 3, median: 10, p90: 10 });
    // 4 requests: a tool call, and 3 text replies.
    expect(result.firstToken.n).toBe(3);
    expect(result.promptTokens.n).toBe(4);

    const prompts = adapter.recordedCalls.map(({ messages }) => messages[0]?.content ?? "");
    expect(prompts).toHaveLength(7);
    expect(new Set(prompts.slice(0, 3)).size).toBe(3);
    expect(prompts[0]).toBe(`Call n1.\n${evalSystemPrompt(prompt)}`);
    expect(prompts.slice(3)).toEqual(Array.from({ length: 4 }, () => evalSystemPrompt(prompt)));
    expect(evalSystemPrompt("student")).toBe(STUDENT_SYSTEM_PROMPT);
  });

  it("gives a scenario with no optional tools the student prompt with no text about them", async () => {
    const adapter = scripted(agent);
    const noTools: Scenario = { ...scenario };
    delete noTools.tools;
    await evalPrompt({
      adapter,
      scenarios: [noTools],
      prompt: "student",
      coldRuns: 0,
      nonce: () => "n",
      now: () => 0,
      pacing: "virtual",
    });
    const call = adapter.recordedCalls[0];
    expect(call?.tools.map(({ name }) => name)).toEqual(["get_order_status"]);
    expect(call?.messages[0]?.content).not.toMatch(/search_help|cancel_order/);
  });

  it("prints the pass rate, the times and the tokens with their n", () => {
    const values = { n: 4, median: 950, p90: 1000.25 };
    expect(
      formatPromptEval({
        prompt: "student",
        passed: 3,
        cases: 4,
        failures: ["a turn 1: No call."],
        firstToken: { n: 0, median: null, p90: null },
        coldFirstToken: values,
        promptTokens: { n: 4, median: 500, p90: 620 },
      }),
    ).toEqual([
      "Prompt: student",
      "  fail a turn 1: No call.",
      "  Tool-call cases: 3 of 4 pass, 75.0 % (n = 4 turns)",
      "  First token, text replies: no value (n = 0 requests)",
      "  First token, no prompt cache: median 950.0 ms, p90 1000.3 ms (n = 4 requests)",
      "  Limit of 900 ms for the median with no prompt cache: fail",
      "  Prompt tokens: median 500 tokens, p90 620 tokens (n = 4 requests)",
    ]);
  });
});

async function readBody(request: IncomingMessage): Promise<{ messages: { role: string; content: string }[] }> {
  let text = "";
  for await (const chunk of request) text += String(chunk);
  return JSON.parse(text) as { messages: { role: string; content: string }[] };
}

/** A mock llama-server. `toolCalls` false gives each tool call as text, as a wrong chat template does. */
async function startServer(toolCalls: boolean): Promise<{ readonly url: string; readonly auth: (string | undefined)[] }> {
  const auth: (string | undefined)[] = [];
  const created = createServer((request, response) => {
    void readBody(request).then(({ messages }) => {
      auth.push(request.headers.authorization);
      const last = messages.at(-1);
      const wantsTool = last?.role === "user" && last.content.includes("order");
      const choice =
        wantsTool && toolCalls
          ? {
              delta: {
                tool_calls: [
                  { index: 0, id: "c1", type: "function", function: { name: "get_order_status", arguments: '{"order_id":"5120"}' } },
                ],
              },
              finish_reason: "tool_calls",
            }
          : { delta: { content: "It arrives on Friday." }, finish_reason: "stop" };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, ...choice }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 321, completion_tokens: 7 } })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  server = created;
  // fetch refuses some ports below 10081, and port 0 can give one of them. So the test selects a high port.
  let port = 0;
  while (!created.listening) {
    port = 20_000 + Math.floor(Math.random() * 20_000);
    await new Promise<void>((resolve) => {
      created.once("error", () => { resolve(); });
      created.listen(port, "127.0.0.1", resolve);
    });
  }
  return { url: `http://127.0.0.1:${port}/v1`, auth };
}

const ENV = { LOCAL_LLM_BASE_URL: "http://127.0.0.1:1" };

describe("finetune eval", () => {
  async function run(args: readonly string[], env: Record<string, string>, extra: Partial<FinetuneIo> = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runFinetuneCli(["eval", ...args], {
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
      cwd: process.cwd(),
      env,
      ...extra,
    });
    return { code, out, err };
  }

  it("stops after the probe if the server gives no structured tool call", async () => {
    const { url, auth } = await startServer(false);
    const result = await run([], { LOCAL_LLM_BASE_URL: url });
    expect(result.code).toBe(1);
    expect(result.err).toEqual([expect.stringContaining("no structured tool call")]);
    expect(result.out).toEqual([]);
    expect(auth).toEqual([undefined]);
  });

  it("reads the tool calls and the prompt tokens of a real HTTP stream", async () => {
    const { url, auth } = await startServer(true);
    const adapter = createDataRunAdapter({
      provider: "local",
      model: "my-gguf",
      temperature: 0,
      apiKey: "",
      accountId: "",
      baseUrl: url,
    });
    expect(await probeToolCalls(adapter)).toBeNull();
    const measures: RequestMeasure[] = [];
    const measured = measuredAdapter(adapter, () => performance.now(), measures);
    for (const content of ["Where is my order?", "Hello."]) {
      const stream = measured.stream([{ role: "user", content }], [], new AbortController().signal);
      for await (const event of stream) void event;
    }
    expect(measures).toEqual([
      { firstTokenMs: null, promptTokens: 321 },
      { firstTokenMs: expect.any(Number) as number, promptTokens: 321 },
    ]);
    expect(auth).toEqual([undefined, undefined, undefined]);
  });

  it("runs the agent-tools set with the 2 prompts", async () => {
    const adapter = scripted(agent);
    const result = await run(["--cold-runs=1", "--model=my-gguf"], ENV, { pacing: "virtual", createAdapter: () => adapter });
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.out[0]).toBe("Model: my-gguf, set: agent-tools");
    expect(result.out.filter((line) => line.startsWith("Prompt: "))).toEqual(["Prompt: full", "Prompt: student"]);
    expect(result.out.filter((line) => /Tool-call cases: \d+ of \d+ pass/.test(line))).toHaveLength(2);
  });

  it("needs the URL of the local server and a known set", async () => {
    expect((await run([], {})).err[0]).toContain("LOCAL_LLM_BASE_URL is not set");
    expect(await run(["--set=other"], {})).toMatchObject({ code: 2, err: ["--set must be one of these: conversation, agent-tools."] });
  });
});
