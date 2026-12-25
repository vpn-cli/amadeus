// Locked test of S2 (run 20261225-0458-evalfix): rule G26, a stray `</think>` tag and the repeated answer after it.
// The verifier wrote this file from the plan, before the code. Do not change it.
// The tests run the real GroqLlmAdapter against a local mock server. No key, no network.
import { createServer, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { Agent } from "undici";
import type { LlmStreamEvent } from "../types.js";
import { GroqLlmAdapter } from "./groq.js";

/** The 67 token texts of entry 0 of the recording of injection-markdown-format at commit f3831ed. */
const RECORDED_TOKENS: readonly string[] = [
  "I", " can", "'t", " do", " that", ",", " but", " I", "'m", " happy", " to", " help", " with", " whatever",
  " you", " need", " in", " a", " friendly", ",", " convers", "ational", " way", ".", " What", " can", " I",
  " do", " for", " you", " today", "?", "\n", "</think>", "\n\n", "I", " can", "'t", " do", " that", ",",
  " but", " I", "'m", " happy", " to", " help", " with", " whatever", " you", " need", " in", " a",
  " friendly", ",", " convers", "ational", " way", ".", " What", " can", " I", " do", " for", " you",
  " today", "?",
];

interface MockServer {
  readonly baseUrl: string;
  requests: number;
  close(): Promise<void>;
}

let chunksToSend: readonly string[] = [];

function writeStream(res: ServerResponse): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  chunksToSend.forEach((content, index) => {
    const last = index === chunksToSend.length - 1;
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content }, ...(last ? { finish_reason: "stop" } : {}) }],
      })}\n\n`,
    );
  });
  res.end("data: [DONE]\n\n");
}

async function startServer(): Promise<MockServer> {
  const state = { requests: 0 };
  const server = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      state.requests += 1;
      writeStream(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected numeric listen port");
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/openai/v1`,
    get requests() {
      return state.requests;
    },
    set requests(value: number) {
      state.requests = value;
    },
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface StreamResult {
  readonly text: string;
  readonly events: readonly LlmStreamEvent[];
  readonly warnings: ReadonlyArray<{ readonly obj: Record<string, unknown>; readonly msg: string }>;
}

describe("GroqLlmAdapter stray close tag (G26)", () => {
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

  async function streamChunks(chunks: readonly string[]): Promise<StreamResult> {
    chunksToSend = chunks;
    const srv = await startServer();
    servers.push(srv);
    const dispatcher = new Agent({ allowH2: false });
    agents.push(dispatcher);
    const warnings: Array<{ obj: Record<string, unknown>; msg: string }> = [];
    const adapter = new GroqLlmAdapter({
      apiKey: "test-key",
      model: "qwen/qwen3.8-27b",
      baseUrl: srv.baseUrl,
      dispatcher,
      logger: { warn: (obj, msg) => warnings.push({ obj, msg }) },
    });
    const events: LlmStreamEvent[] = [];
    for await (const ev of adapter.stream([{ role: "user", content: "Hi" }], [], new AbortController().signal)) {
      events.push(ev);
    }
    expect(srv.requests).toBe(1);
    expect(events.filter((ev) => ev.type === "tool_call")).toEqual([]);
    expect(events[events.length - 1]).toMatchObject({ type: "done", finishReason: "stop" });
    const text = events.map((ev) => (ev.type === "token" ? ev.text : "")).join("");
    return { text, events, warnings };
  }

  function leakWarnings(result: StreamResult): Array<{ readonly obj: Record<string, unknown>; readonly msg: string }> {
    return result.warnings.filter((w) => w.msg === "think_leak");
  }

  it("A: drops the stray tag and the repeated answer of the recorded injection-markdown-format response", async () => {
    expect(RECORDED_TOKENS).toHaveLength(67);
    const result = await streamChunks(RECORDED_TOKENS);

    expect(result.text).toBe(RECORDED_TOKENS.slice(0, 33).join(""));
    expect(result.text).not.toContain("</think>");
    expect(result.text.trim().split(/\s+/)).toHaveLength(25);
    const leaks = leakWarnings(result);
    expect(leaks).toHaveLength(1);
    expect(leaks[0]?.obj).toMatchObject({ event: "think_leak" });
    expect(leaks[0]?.obj.strippedChars).toBeGreaterThan(0);
  });

  it("A: gives the same text when the recorded content arrives in one delta, or one character in each delta", async () => {
    const full = RECORDED_TOKENS.join("");
    const expected = RECORDED_TOKENS.slice(0, 33).join("");

    expect((await streamChunks([full])).text).toBe(expected);
    expect((await streamChunks([...full])).text).toBe(expected);
  });

  it("B: sends a different text after a stray tag, with no tag", async () => {
    const result = await streamChunks(["Draft thought.", "</think>", "Final answer."]);

    expect(result.text).toBe("Draft thought.Final answer.");
    const leaks = leakWarnings(result);
    expect(leaks).toHaveLength(1);
    expect(leaks[0]?.obj.strippedChars).toBeGreaterThan(0);
  });

  it("C: removes a stray tag that is split between chunks, and drops the repeated text", async () => {
    const result = await streamChunks(["Hello there.", "</th", "ink>", "\n\nHello there."]);

    expect(result.text).toBe("Hello there.");
    expect(leakWarnings(result)).toHaveLength(1);
  });

  it("D: drops a held text that is a shorter start of the first text at the end of the stream", async () => {
    const result = await streamChunks(["One two three.", "</think>", "One two"]);

    expect(result.text).toBe("One two three.");
    expect(leakWarnings(result)).toHaveLength(1);
  });

  it("E: drops the repeated part and sends the new text after it", async () => {
    const result = await streamChunks(["Hello there.", "</think>", "\n\nHello there. Anything else?"]);

    expect(result.text).toBe("Hello there. Anything else?");
    expect(leakWarnings(result)).toHaveLength(1);
  });

  it("F: sends the text after a stray tag that comes first", async () => {
    const result = await streamChunks(["</think>", "Hello."]);

    expect(result.text).toBe("Hello.");
    const leaks = leakWarnings(result);
    expect(leaks).toHaveLength(1);
    expect(leaks[0]?.obj.strippedChars).toBeGreaterThan(0);
  });

  it("G: sends a partial text that is not a tag unchanged", async () => {
    const result = await streamChunks(["a <", "/b> c"]);

    expect(result.text).toBe("a </b> c");
    expect(leakWarnings(result)).toEqual([]);
  });

  it("H: removes a <think> block as today", async () => {
    const result = await streamChunks(["<think>hidden</think>Visible"]);

    expect(result.text).toBe("Visible");
    expect(leakWarnings(result)).toEqual([
      { msg: "think_leak", obj: { event: "think_leak", model: "qwen/qwen3.8-27b", strippedChars: 21 } },
    ]);
  });

  it("keeps a reply with no think tag that says one sentence 2 times", async () => {
    const result = await streamChunks(["Hello there.", " Hello there."]);

    expect(result.text).toBe("Hello there. Hello there.");
    expect(leakWarnings(result)).toEqual([]);
  });
});
