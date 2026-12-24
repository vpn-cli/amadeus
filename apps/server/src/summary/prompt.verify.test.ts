import type { TranscriptItem, TranscriptToolCall } from "@amadeus/protocol";
import { describe, expect, it } from "vitest";
import { BASE_SYSTEM_PROMPT_V3 } from "../pipeline/prompt.js";
import {
  buildSummaryRequest,
  hasUserTurn,
  SUMMARY_MAX_TOOL_JSON_CHARS,
  SUMMARY_MAX_TRANSCRIPT_CHARS,
  SUMMARY_OMITTED_LINE,
  SUMMARY_PROMPT_VERSION,
  SUMMARY_SYSTEM_PROMPT,
} from "./prompt.js";

function item(
  fields: Pick<TranscriptItem, "turn_id" | "role" | "text"> & Partial<TranscriptItem>,
): TranscriptItem {
  return {
    kind: "reply",
    spoken_text: null,
    played_ms: null,
    interrupted: false,
    heard_estimated: false,
    tool_calls: [],
    created_at: 0,
    ...fields,
  };
}

function tool(fields: Partial<TranscriptToolCall> = {}): TranscriptToolCall {
  return {
    name: "get_order_status",
    args: { order_id: "1042" },
    result: { order_id: "1042", status: "shipped" },
    ok: true,
    duration_ms: 12,
    ...fields,
  };
}

function userContent(transcript: readonly TranscriptItem[], endReason: string | null = "user_end_call"): string {
  const request = buildSummaryRequest({ transcript, endReason });
  const message = request.messages[1];
  if (message === undefined || typeof message.content !== "string") {
    throw new Error("the request has no user message with text");
  }
  return message.content;
}

const E1_TRANSCRIPT: readonly TranscriptItem[] = [
  item({ turn_id: 1, role: "user", text: "Check  order\n1042" }),
  item({
    turn_id: 1,
    role: "agent",
    text: "Your order 1042 has shipped.",
    tool_calls: [tool()],
  }),
  item({ turn_id: 2, role: "user", text: "Thanks, bye" }),
  item({
    turn_id: 2,
    role: "agent",
    text: "You are welcome. Have a good day.",
    spoken_text: "You are wel",
    interrupted: true,
  }),
  item({ turn_id: 3, role: "agent", kind: "clip", text: "Goodbye." }),
];

const E1_OUTPUT = [
  "End reason: user_end_call",
  "Transcript:",
  "[1] user: Check order 1042",
  '[1] tool get_order_status args={"order_id":"1042"} ok=true result={"order_id":"1042","status":"shipped"}',
  "[1] agent: Your order 1042 has shipped.",
  "[2] user: Thanks, bye",
  "[2] agent (interrupted): You are wel",
  "[3] agent (clip): Goodbye.",
].join("\n");

describe("verify S1: buildSummaryRequest", () => {
  it("the constants have the plan values", () => {
    expect(SUMMARY_PROMPT_VERSION).toBe("summary-v1");
    expect(SUMMARY_MAX_TRANSCRIPT_CHARS).toBe(12_000);
    expect(SUMMARY_MAX_TOOL_JSON_CHARS).toBe(400);
    expect(SUMMARY_OMITTED_LINE).toBe("[earlier turns omitted]");
  });

  it("example E1 gives exactly the 8 lines of E1", () => {
    expect(userContent(E1_TRANSCRIPT)).toBe(E1_OUTPUT);
  });

  it("the request has 2 messages, no tools and the prompt version summary-v1", () => {
    const request = buildSummaryRequest({ transcript: E1_TRANSCRIPT, endReason: "user_end_call" });
    expect(request.tools).toHaveLength(0);
    expect(request.messages).toHaveLength(2);
    expect(request.messages[0]).toEqual({ role: "system", content: SUMMARY_SYSTEM_PROMPT });
    expect(request.messages[1]?.role).toBe("user");
    expect(request.promptVersion).toBe("summary-v1");
  });

  it("the user message has the text of each turn, the tool name and the tool result", () => {
    const content = userContent(E1_TRANSCRIPT);
    for (const text of ["Check order 1042", "has shipped", "Thanks, bye", "get_order_status", "shipped"]) {
      expect(content).toContain(text);
    }
  });

  it("endReason null gives the line End reason: unknown", () => {
    const content = userContent([item({ turn_id: 1, role: "user", text: "hi" })], null);
    expect(content.split("\n")[0]).toBe("End reason: unknown");
  });

  it("a user item with a tool call gives the user line, then the tool line", () => {
    const content = userContent([
      item({ turn_id: 4, role: "user", text: "Where is 7?", tool_calls: [tool({ ok: false, result: { error: "x" } })] }),
    ]);
    expect(content.split("\n")).toEqual([
      "End reason: user_end_call",
      "Transcript:",
      "[4] user: Where is 7?",
      '[4] tool get_order_status args={"order_id":"1042"} ok=false result={"error":"x"}',
    ]);
  });

  it("args undefined gives args=null, and result undefined gives result=null", () => {
    const content = userContent([
      item({ turn_id: 1, role: "user", text: "hi", tool_calls: [tool({ args: undefined, result: undefined })] }),
    ]);
    expect(content.split("\n")[3]).toBe("[1] tool get_order_status args=null ok=true result=null");
  });

  it("a long tool result is cut to 400 characters of JSON plus ...", () => {
    const content = userContent([
      item({ turn_id: 1, role: "user", text: "hi", tool_calls: [tool({ result: "x".repeat(500) })] }),
    ]);
    const line = content.split("\n")[3] ?? "";
    const after = line.slice(line.indexOf("result=") + "result=".length);
    expect(after).toHaveLength(403);
    expect(after).toBe(JSON.stringify("x".repeat(500)).slice(0, 400) + "...");
  });

  it("a user item with a text of only spaces gives no speech line", () => {
    const content = userContent([
      item({ turn_id: 1, role: "user", text: "   " }),
      item({ turn_id: 1, role: "agent", text: "Hello." }),
    ]);
    expect(content.split("\n")).toEqual([
      "End reason: user_end_call",
      "Transcript:",
      "[1] agent: Hello.",
    ]);
  });

  it("an interrupted agent item with no spoken text uses text, and a clip can be interrupted", () => {
    const content = userContent([
      item({ turn_id: 1, role: "agent", text: "Full text.", spoken_text: "  ", interrupted: true }),
      item({ turn_id: 2, role: "agent", kind: "clip", text: "One moment.", interrupted: true }),
    ]);
    expect(content.split("\n").slice(2)).toEqual([
      "[1] agent (interrupted): Full text.",
      "[2] agent (clip, interrupted): One moment.",
    ]);
  });

  it("cap: 300 user items keep the last 106 lines after the omitted line", () => {
    const transcript = Array.from({ length: 300 }, (_, i) =>
      item({ turn_id: i + 1, role: "user", text: "a".repeat(100) }),
    );
    const lines = userContent(transcript).split("\n");
    expect(lines[0]).toBe("End reason: user_end_call");
    expect(lines[1]).toBe("Transcript:");
    expect(lines[2]).toBe("[earlier turns omitted]");
    const itemLines = lines.slice(3);
    expect(itemLines).toHaveLength(106);
    expect(itemLines[0]?.startsWith("[195] user: ")).toBe(true);
    expect(itemLines[105]?.startsWith("[300] user: ")).toBe(true);
  });

  it("no omitted line when the transcript is short", () => {
    expect(userContent(E1_TRANSCRIPT)).not.toContain(SUMMARY_OMITTED_LINE);
  });

  it("buildSummaryRequest does not change its input", () => {
    const transcript = E1_TRANSCRIPT.map((x) => ({ ...x }));
    const before = JSON.stringify(transcript);
    buildSummaryRequest({ transcript, endReason: "user_end_call" });
    expect(JSON.stringify(transcript)).toBe(before);
  });
});

describe("verify S1: hasUserTurn", () => {
  it("false for [], for agent items only and for a user text of spaces; true for hi", () => {
    expect(hasUserTurn([])).toBe(false);
    expect(
      hasUserTurn([
        item({ turn_id: 1, role: "agent", text: "Hello." }),
        item({ turn_id: 2, role: "agent", kind: "clip", text: "Goodbye." }),
      ]),
    ).toBe(false);
    expect(hasUserTurn([item({ turn_id: 1, role: "user", text: "   " })])).toBe(false);
    expect(hasUserTurn([item({ turn_id: 1, role: "user", text: "hi" })])).toBe(true);
  });
});

describe("verify S1: SUMMARY_SYSTEM_PROMPT", () => {
  it("names the 6 keys with quotes and the word JSON, has 1500 characters or less, and is not the call prompt", () => {
    for (const key of ['"intent"', '"orders"', '"order_id"', '"status"', '"result"', '"follow_up"']) {
      expect(SUMMARY_SYSTEM_PROMPT).toContain(key);
    }
    expect(SUMMARY_SYSTEM_PROMPT).toContain("JSON");
    expect(SUMMARY_SYSTEM_PROMPT.length).toBeLessThanOrEqual(1500);
    expect(SUMMARY_SYSTEM_PROMPT.includes(BASE_SYSTEM_PROMPT_V3)).toBe(false);
  });
});
