// Locked test of the verifier (run 20261227-0135-promptfix, subtask S5). Do not change it.
// The request size is measured on the 119 recorded requests. The voice-v3.3 rebuild of each
// recorded request is the recorded request, so the "before" side is the real request.
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { LlmMessage } from "@amadeus/server/src/adapters/types.js";
import { BASE_SYSTEM_PROMPT_V4 } from "@amadeus/server/src/pipeline/prompt.js";
import { estimateMessageTokens } from "@amadeus/server/src/runtime/turn-store.js";
import { TOOLS_V4_DEFINITIONS, TOOLS_V5_DEFINITIONS } from "@amadeus/server/src/tools/registry.js";
import { describe, expect, it } from "vitest";
import { readRecording } from "../replay/recording-store.js";
import type { LlmRequest } from "../replay/request-key.js";
import { historyTokensOf, rebuildRequest, requestChars } from "./measure.js";

const RECORDINGS_DIR = fileURLToPath(new URL("../../recordings/conversation", import.meta.url));

async function recordedRequests(): Promise<{ files: number; requests: LlmRequest[] }> {
  const names = readdirSync(RECORDINGS_DIR).filter((n) => n.endsWith(".json")).sort();
  const requests: LlmRequest[] = [];
  for (const name of names) {
    const recording = await readRecording(path.join(RECORDINGS_DIR, name));
    expect(recording).not.toBeNull();
    requests.push(...recording!.entries.map((entry) => entry.request));
  }
  return { files: names.length, requests };
}

const toolsOf = (request: LlmRequest) => ({
  helpSearch: request.tools.some((t) => t.name === "search_help"),
  actionTool: request.tools.some((t) => t.name === "cancel_order"),
});

describe("prompt size measure", () => {
  it("rebuilds each of the 119 recorded requests unchanged with voice-v3.3", async () => {
    const { files, requests } = await recordedRequests();
    expect(files).toBe(40);
    expect(requests).toHaveLength(119);
    for (const request of requests) {
      expect(rebuildRequest(request, "voice-v3.3", toolsOf(request))).toEqual(request);
    }
  });

  it("rebuilds a recorded request with the voice-v4 prompt, tools and layout", async () => {
    const { requests } = await recordedRequests();
    const recorded = requests[0]!;
    const rebuilt = rebuildRequest(recorded, "voice-v4", toolsOf(recorded));
    const userIndex = rebuilt.messages.map((m) => m.role).lastIndexOf("user");
    expect(rebuilt.model).toBe(recorded.model);
    expect(rebuilt.toolChoice).toBe(recorded.toolChoice);
    expect(rebuilt.messages[0]).toEqual({ role: "system", content: BASE_SYSTEM_PROMPT_V4 });
    expect(rebuilt.messages[userIndex - 1]!.role).toBe("system");
    expect(rebuilt.messages[userIndex - 1]!.content!.startsWith("Current local time:")).toBe(true);
    expect(rebuilt.messages[userIndex]).toEqual(recorded.messages[recorded.messages.map((m) => m.role).lastIndexOf("user")]);
    expect(rebuilt.tools).toEqual(TOOLS_V5_DEFINITIONS);
    expect(requestChars(rebuilt)).toBeLessThan(requestChars(recorded));
  });

  it("throws for a request whose system message is not a voice-v3.3 prompt", () => {
    const request: LlmRequest = {
      model: "m",
      toolChoice: "auto",
      messages: [
        { role: "system", content: "Some other prompt." },
        { role: "user", content: "Hi." },
      ],
      tools: [...TOOLS_V4_DEFINITIONS],
    };
    expect(() => rebuildRequest(request, "voice-v4", { helpSearch: false, actionTool: false })).toThrow();
  });

  it("counts the characters of the messages, the tool calls and the tool definitions", () => {
    const tool = TOOLS_V4_DEFINITIONS[0]!;
    const argumentsJson = '{"order_id":"1042"}';
    const messages: LlmMessage[] = [
      { role: "system", content: "abc" },
      { role: "user", content: "hello" },
      { role: "assistant", content: null, tool_calls: [{ id: "call-1", name: "get_order_status", argumentsJson }] },
      { role: "tool", tool_call_id: "call-1", content: '{"ok":1}' },
    ];
    const expected =
      3 +
      5 +
      "get_order_status".length +
      argumentsJson.length +
      8 +
      JSON.stringify({ name: tool.name, description: tool.description, parametersJsonSchema: tool.parametersJsonSchema }).length;
    expect(requestChars({ messages, tools: [tool] })).toBe(expected);
    expect(requestChars({ messages: [], tools: [] })).toBe(0);
  });

  it("gives the estimated tokens of the history between the system message and the last user message", () => {
    const history: LlmMessage[] = [
      { role: "user", content: "Where is order 1042?" },
      { role: "assistant", content: "It arrives tomorrow." },
    ];
    const request: LlmRequest = {
      model: "m",
      toolChoice: "auto",
      messages: [
        { role: "system", content: "prompt" },
        ...history,
        { role: "user", content: "Thanks." },
        { role: "assistant", content: null, tool_calls: [{ id: "c", name: "get_order_status", argumentsJson: "{}" }] },
        { role: "tool", tool_call_id: "c", content: "{}" },
      ],
      tools: [],
    };
    expect(historyTokensOf(request)).toBe(history.reduce((sum, m) => sum + estimateMessageTokens(m), 0));
  });
});
