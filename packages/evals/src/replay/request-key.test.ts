import { createHash } from "node:crypto";
import type { LlmMessage, ToolDefinition } from "@amadeus/server/src/adapters/types.js";
import { describe, expect, it } from "vitest";
import {
  buildLlmRequest,
  describeRequestDifference,
  llmRequestKey,
  normalizeLlmRequest,
  type LlmRequest,
} from "./request-key.js";

const MODEL = "qwen/qwen3.8-27b";

const ORDER_TOOL: ToolDefinition = {
  name: "get_order_status",
  description: "Gives the status of one order.",
  parametersJsonSchema: {
    type: "object",
    properties: { order_id: { type: "string" } },
    required: ["order_id"],
  },
};

const MESSAGES: readonly LlmMessage[] = [
  { role: "system", content: "You are a voice agent." },
  { role: "user", content: "Where is order 1042?" },
  {
    role: "assistant",
    content: null,
    tool_calls: [{ id: "call_1", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' }],
  },
  { role: "tool", content: '{"status":"in_transit"}', tool_call_id: "call_1" },
];

function request(overrides: Partial<LlmRequest> = {}): LlmRequest {
  return { ...buildLlmRequest(MODEL, MESSAGES, [ORDER_TOOL], "auto"), ...overrides };
}

describe("buildLlmRequest", () => {
  it("uses the tool choice auto if none is given", () => {
    expect(buildLlmRequest(MODEL, MESSAGES, [ORDER_TOOL]).toolChoice).toBe("auto");
    expect(buildLlmRequest(MODEL, MESSAGES, [ORDER_TOOL])).toEqual(request());
  });

  it("makes a copy, so a later change to the input has no effect", () => {
    const messages: LlmMessage[] = [{ role: "user", content: "Hello." }];
    const tool = { ...ORDER_TOOL, parametersJsonSchema: { type: "object", properties: {} as Record<string, unknown> } };
    const built = buildLlmRequest(MODEL, messages, [tool]);
    const keyBefore = llmRequestKey(built);

    messages.push({ role: "user", content: "One more." });
    tool.parametersJsonSchema.properties["order_id"] = { type: "string" };

    expect(built.messages).toHaveLength(1);
    expect(llmRequestKey(built)).toBe(keyBefore);
  });

  it("leaves out a property with the value undefined", () => {
    const message = { role: "user", content: "Hello.", tool_call_id: undefined } as unknown as LlmMessage;

    expect(buildLlmRequest(MODEL, [message], []).messages[0]).toEqual({ role: "user", content: "Hello." });
    expect(Object.keys(buildLlmRequest(MODEL, [message], []).messages[0] ?? {})).toEqual(["role", "content"]);
  });

  it("keeps only the fields of the adapter contract, in a fixed sequence", () => {
    const message = { tool_call_id: "call_1", internalNote: "x", content: "{}", role: "tool" } as LlmMessage;
    const tool = { internalNote: "x", parametersJsonSchema: {}, description: "d", name: "n" } as ToolDefinition;
    const built = buildLlmRequest(MODEL, [message], [tool]);

    expect(JSON.stringify(built)).toBe(
      '{"model":"qwen/qwen3.8-27b","toolChoice":"auto",' +
        '"messages":[{"role":"tool","content":"{}","tool_call_id":"call_1"}],' +
        '"tools":[{"name":"n","description":"d","parametersJsonSchema":{}}]}',
    );
  });
});

describe("normalizeLlmRequest", () => {
  it("gives an equal request for a request that is normalized", () => {
    expect(normalizeLlmRequest(request())).toEqual(request());
    expect(normalizeLlmRequest(request())).not.toBe(request());
  });

  it("keeps the sequence of the fields of a tool call", () => {
    const call = { argumentsJson: "{}", extra: 1, name: "get_order_status", id: "call_1" };
    const normal = normalizeLlmRequest(request({ messages: [{ role: "assistant", content: null, tool_calls: [call] }] }));

    expect(JSON.stringify(normal.messages[0])).toBe(
      '{"role":"assistant","content":null,"tool_calls":[{"id":"call_1","name":"get_order_status","argumentsJson":"{}"}]}',
    );
  });
});

describe("llmRequestKey", () => {
  it("is the SHA-256 hash of the canonical JSON of the request", () => {
    const small = buildLlmRequest("m", [{ role: "user", content: "Hi" }], [], "required");
    const canonical = '{"messages":[{"content":"Hi","role":"user"}],"model":"m","toolChoice":"required","tools":[]}';

    expect(llmRequestKey(small)).toBe(createHash("sha256").update(canonical, "utf8").digest("hex"));
    expect(llmRequestKey(small)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("gives the same key for the same request", () => {
    expect(llmRequestKey(request())).toBe(llmRequestKey(request()));
  });

  it("does not change with the sequence of the keys in an object", () => {
    const reordered: LlmRequest = {
      tools: [
        {
          parametersJsonSchema: {
            required: ["order_id"],
            properties: { order_id: { type: "string" } },
            type: "object",
          },
          description: ORDER_TOOL.description,
          name: ORDER_TOOL.name,
        },
      ],
      messages: [
        { content: "You are a voice agent.", role: "system" },
        { content: "Where is order 1042?", role: "user" },
        {
          tool_calls: [{ argumentsJson: '{"order_id":"1042"}', name: "get_order_status", id: "call_1" }],
          content: null,
          role: "assistant",
        },
        { tool_call_id: "call_1", content: '{"status":"in_transit"}', role: "tool" },
      ],
      toolChoice: "auto",
      model: MODEL,
    };

    expect(llmRequestKey(reordered)).toBe(llmRequestKey(request()));
  });

  it("does not change with a property that is not a part of the request", () => {
    const withExtra = { ...request(), recordedAt: "2026-12-22T10:00:00Z" } as LlmRequest;

    expect(llmRequestKey(withExtra)).toBe(llmRequestKey(request()));
  });

  it("does not change with a field that is not in the adapter contract", () => {
    const withExtra: LlmRequest = {
      ...request(),
      messages: MESSAGES.map((message) => ({ ...message, internalNote: "x" }) as LlmMessage),
      tools: [{ ...ORDER_TOOL, internalNote: "x" } as ToolDefinition],
    };

    expect(llmRequestKey(withExtra)).toBe(llmRequestKey(request()));
  });

  it.each<[string, LlmRequest]>([
    ["the model", request({ model: "openai/gpt-oss-120b" })],
    ["the tool choice", request({ toolChoice: "required" })],
    ["the text of a message", request({ messages: [...MESSAGES.slice(0, 1), { role: "user", content: "Where is order 1089?" }, ...MESSAGES.slice(2)] })],
    ["the role of a message", request({ messages: [{ role: "user", content: "You are a voice agent." }, ...MESSAGES.slice(1)] })],
    ["one more message", request({ messages: [...MESSAGES, { role: "user", content: "Thanks." }] })],
    ["the sequence of the messages", request({ messages: [MESSAGES[1]!, MESSAGES[0]!, ...MESSAGES.slice(2)] })],
    [
      "the arguments of a tool call",
      request({
        messages: [
          ...MESSAGES.slice(0, 2),
          { role: "assistant", content: null, tool_calls: [{ id: "call_1", name: "get_order_status", argumentsJson: '{"order_id":"1089"}' }] },
          ...MESSAGES.slice(3),
        ],
      }),
    ],
    ["the ID of a tool result", request({ messages: [...MESSAGES.slice(0, 3), { role: "tool", content: '{"status":"in_transit"}', tool_call_id: "call_2" }] })],
    ["the description of a tool", request({ tools: [{ ...ORDER_TOOL, description: "Another description." }] })],
    ["the schema of a tool", request({ tools: [{ ...ORDER_TOOL, parametersJsonSchema: { type: "object", properties: {} } }] })],
    ["no tools", request({ tools: [] })],
  ])("changes with %s", (_label, changed) => {
    expect(llmRequestKey(changed)).not.toBe(llmRequestKey(request()));
  });

  it("makes a difference between text content that is empty and content that is null", () => {
    const withNull = buildLlmRequest(MODEL, [{ role: "assistant", content: null }], []);
    const withEmpty = buildLlmRequest(MODEL, [{ role: "assistant", content: "" }], []);

    expect(llmRequestKey(withNull)).not.toBe(llmRequestKey(withEmpty));
  });
});

describe("describeRequestDifference", () => {
  it("gives null for equal requests", () => {
    expect(describeRequestDifference(request(), request())).toBeNull();
  });

  it.each<[string, LlmRequest, string]>([
    ["the model", request({ model: "openai/gpt-oss-120b" }), 'the model (recorded "qwen/qwen3.8-27b", now "openai/gpt-oss-120b")'],
    ["the tool choice", request({ toolChoice: "required" }), 'the tool choice (recorded "auto", now "required")'],
    ["the tools", request({ tools: [] }), "the tool definitions"],
    ["the system prompt", request({ messages: [{ role: "system", content: "New prompt." }, ...MESSAGES.slice(1)] }), "message 0 (system)"],
    ["a later message", request({ messages: [...MESSAGES.slice(0, 3), { role: "tool", content: '{"status":"delivered"}', tool_call_id: "call_1" }] }), "message 3 (tool)"],
    ["one more message", request({ messages: [...MESSAGES, { role: "user", content: "Thanks." }] }), "the number of messages (recorded 4, now 5)"],
    ["one less message", request({ messages: MESSAGES.slice(0, 2) }), "the number of messages (recorded 4, now 2)"],
  ])("names %s", (_label, actual, expected) => {
    expect(describeRequestDifference(request(), actual)).toBe(expected);
  });

  it("names the first difference only", () => {
    const actual = request({ model: "other", toolChoice: "required", tools: [] });

    expect(describeRequestDifference(request(), actual)).toBe('the model (recorded "qwen/qwen3.8-27b", now "other")');
  });
});
