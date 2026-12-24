import type { TranscriptItem, TranscriptToolCall } from "@amadeus/protocol";
import { describe, expect, it } from "vitest";
import { BASE_SYSTEM_PROMPT_V3 } from "../pipeline/prompt.js";
import {
  buildSummaryRequest,
  hasUserTurn,
  SUMMARY_OMITTED_LINE,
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

function call(fields: Partial<TranscriptToolCall> = {}): TranscriptToolCall {
  return {
    name: "get_order_status",
    args: { order_id: "1042" },
    result: { order_id: "1042", status: "shipped" },
    ok: true,
    duration_ms: 12,
    ...fields,
  };
}

function lines(transcript: readonly TranscriptItem[], endReason: string | null = "user_end_call"): string[] {
  const content = buildSummaryRequest({ transcript, endReason }).messages[1]?.content;
  if (typeof content !== "string") throw new Error("no user text");
  return content.split("\n");
}

describe("buildSummaryRequest", () => {
  it("example E1 gives the 8 lines, with LF and no line break at the end", () => {
    const request = buildSummaryRequest({
      endReason: "user_end_call",
      transcript: [
        item({ turn_id: 1, role: "user", text: "Check  order\n1042" }),
        item({ turn_id: 1, role: "agent", text: "Your order 1042 has shipped.", tool_calls: [call()] }),
        item({ turn_id: 2, role: "user", text: "Thanks, bye" }),
        item({
          turn_id: 2,
          role: "agent",
          text: "You are welcome. Have a good day.",
          spoken_text: "You are wel",
          interrupted: true,
        }),
        item({ turn_id: 3, role: "agent", kind: "clip", text: "Goodbye." }),
      ],
    });
    expect(request.messages[1]?.content).toBe(
      "End reason: user_end_call\n" +
        "Transcript:\n" +
        "[1] user: Check order 1042\n" +
        '[1] tool get_order_status args={"order_id":"1042"} ok=true result={"order_id":"1042","status":"shipped"}\n' +
        "[1] agent: Your order 1042 has shipped.\n" +
        "[2] user: Thanks, bye\n" +
        "[2] agent (interrupted): You are wel\n" +
        "[3] agent (clip): Goodbye.",
    );
  });

  it("gives 2 messages, no tools and the prompt version summary-v1", () => {
    const request = buildSummaryRequest({ transcript: [], endReason: "server_shutdown" });
    expect(request.promptVersion).toBe("summary-v1");
    expect(request.tools).toEqual([]);
    expect(request.messages).toHaveLength(2);
    expect(request.messages[0]).toEqual({ role: "system", content: SUMMARY_SYSTEM_PROMPT });
    expect(request.messages[1]).toEqual({
      role: "user",
      content: "End reason: server_shutdown\nTranscript:",
    });
  });

  it("endReason null gives End reason: unknown", () => {
    expect(lines([], null)[0]).toBe("End reason: unknown");
  });

  it("a user item gives its speech line before its tool lines", () => {
    expect(lines([item({ turn_id: 5, role: "user", text: "Order 9?", tool_calls: [call({ ok: false })] })])).toEqual([
      "End reason: user_end_call",
      "Transcript:",
      "[5] user: Order 9?",
      '[5] tool get_order_status args={"order_id":"1042"} ok=false result={"order_id":"1042","status":"shipped"}',
    ]);
  });

  it("undefined args and result give null", () => {
    expect(
      lines([item({ turn_id: 1, role: "user", text: "x", tool_calls: [call({ args: undefined, result: undefined })] })])[3],
    ).toBe("[1] tool get_order_status args=null ok=true result=null");
  });

  it("cuts a long JSON text to 400 characters and adds ...", () => {
    const line = lines([
      item({ turn_id: 1, role: "user", text: "x", tool_calls: [call({ result: "x".repeat(500) })] }),
    ])[3] ?? "";
    const after = line.split("result=")[1] ?? "";
    expect(after).toHaveLength(403);
    expect(after.endsWith("...")).toBe(true);
    expect(after.startsWith('"xxx')).toBe(true);
  });

  it("a JSON text of exactly 400 characters is not cut", () => {
    const value = "y".repeat(398);
    const line = lines([item({ turn_id: 1, role: "user", text: "x", tool_calls: [call({ result: value })] })])[3] ?? "";
    expect(line.endsWith(`result=${JSON.stringify(value)}`)).toBe(true);
  });

  it("an empty speech text gives no speech line, and its tool lines stay", () => {
    expect(
      lines([
        item({ turn_id: 1, role: "user", text: "   " }),
        item({ turn_id: 1, role: "agent", text: " \n ", tool_calls: [call()] }),
      ]).slice(2),
    ).toEqual([
      '[1] tool get_order_status args={"order_id":"1042"} ok=true result={"order_id":"1042","status":"shipped"}',
    ]);
  });

  it("an interrupted agent item uses text when spoken_text is null or blank", () => {
    expect(
      lines([
        item({ turn_id: 1, role: "agent", text: "A b.", interrupted: true }),
        item({ turn_id: 2, role: "agent", text: "C d.", spoken_text: " ", interrupted: true, kind: "clip" }),
        item({ turn_id: 3, role: "agent", text: "Full.", spoken_text: "Fu", interrupted: false }),
      ]).slice(2),
    ).toEqual([
      "[1] agent (interrupted): A b.",
      "[2] agent (clip, interrupted): C d.",
      "[3] agent: Full.",
    ]);
  });

  it("cap: 300 user items keep the last 106 item lines after the omitted line", () => {
    const transcript = Array.from({ length: 300 }, (_, i) =>
      item({ turn_id: i + 1, role: "user", text: "a".repeat(100) }),
    );
    const out = lines(transcript);
    expect(out[2]).toBe(SUMMARY_OMITTED_LINE);
    const itemLines = out.slice(3);
    expect(itemLines).toHaveLength(106);
    expect(itemLines[0]?.startsWith("[195] user: ")).toBe(true);
    expect(itemLines[105]?.startsWith("[300] user: ")).toBe(true);
    const size = itemLines.reduce((sum, line) => sum + line.length + 1, 0);
    expect(size).toBeLessThanOrEqual(12_000);
  });

  it("cap: one very long item line stays", () => {
    const out = lines([item({ turn_id: 1, role: "user", text: "b".repeat(20_000) })]);
    expect(out).toHaveLength(3);
    expect(out[2]?.startsWith("[1] user: bbb")).toBe(true);
  });

  it("cap: a long line before a short line is removed, with the omitted line", () => {
    const out = lines([
      item({ turn_id: 1, role: "user", text: "b".repeat(20_000) }),
      item({ turn_id: 1, role: "agent", text: "Ok." }),
    ]);
    expect(out.slice(2)).toEqual([SUMMARY_OMITTED_LINE, "[1] agent: Ok."]);
  });
});

describe("hasUserTurn", () => {
  it("needs a user item with text", () => {
    expect(hasUserTurn([])).toBe(false);
    expect(hasUserTurn([item({ turn_id: 1, role: "agent", text: "Hi." })])).toBe(false);
    expect(hasUserTurn([item({ turn_id: 1, role: "user", text: "   " })])).toBe(false);
    expect(hasUserTurn([item({ turn_id: 1, role: "user", text: "hi" })])).toBe(true);
  });
});

describe("SUMMARY_SYSTEM_PROMPT", () => {
  it("names the 6 keys and JSON, is short and is not the call prompt", () => {
    for (const key of ['"intent"', '"orders"', '"order_id"', '"status"', '"result"', '"follow_up"']) {
      expect(SUMMARY_SYSTEM_PROMPT).toContain(key);
    }
    expect(SUMMARY_SYSTEM_PROMPT).toContain("JSON");
    expect(SUMMARY_SYSTEM_PROMPT.length).toBeLessThanOrEqual(1500);
    expect(SUMMARY_SYSTEM_PROMPT.includes(BASE_SYSTEM_PROMPT_V3)).toBe(false);
  });
});
