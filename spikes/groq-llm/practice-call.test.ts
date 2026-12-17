import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SYSTEM_PROMPT_V3_1T, buildSystemPromptWithTime } from "./config.js";
import {
  PRACTICE_CALL_TIMEZONE,
  PRACTICE_CALL_TURNS,
  PRACTICE_CALL_WALL_NOW_MS,
  buildPracticeCallProbeContext,
} from "./practice-call.js";

const TRANSCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../handoff/out/practice-call-9e56d523.json",
);

function pairs(turnIds: readonly number[]): Array<{ role: string; content: string }> {
  return turnIds.flatMap((id) => {
    const turn = PRACTICE_CALL_TURNS.find((t) => t.turnId === id)!;
    return [
      { role: "user", content: turn.userText },
      { role: "assistant", content: turn.agentText },
    ];
  });
}

describe("practice call 9e56d523 history (runtime InMemoryTurnStore, DESIGN §7.2 / G16)", () => {
  it("builds T2 history from turn 1 only, with known id 1042", () => {
    const ctx = buildPracticeCallProbeContext(2);
    expect(ctx.userText).toBe("What carrier is it handling it?");
    expect(ctx.history).toEqual(pairs([1]));
    expect(ctx.knownOrderIds).toEqual(["1042"]);
  });

  it("builds T8 history from turns 1 to 7 as user + assistant text pairs, with no tool messages", () => {
    const ctx = buildPracticeCallProbeContext(8);
    expect(ctx.userText).toBe("And when will my 1st order arrive?");
    expect(ctx.history).toEqual(pairs([1, 2, 3, 4, 5, 6, 7]));
    expect(ctx.history[3]).toEqual({
      role: "assistant",
      content: "I can't answer that without checking the order again, so let me pull up...",
    });
    expect(ctx.knownOrderIds).toEqual(["1042", "1098", "1089"]);
  });

  it("builds T9 and T10 histories that add the claimed-check replies of turns 8 and 9", () => {
    const t9 = buildPracticeCallProbeContext(9);
    expect(t9.userText).toBe("And did you check?");
    expect(t9.history).toEqual(pairs([1, 2, 3, 4, 5, 6, 7, 8]));
    expect(t9.knownOrderIds).toEqual(["1042", "1098", "1089"]);

    const t10 = buildPracticeCallProbeContext(10);
    expect(t10.userText).toBe("It doesn't seem like you're checking it.");
    expect(t10.history).toEqual(pairs([1, 2, 3, 4, 5, 6, 7, 8, 9]));
    expect(t10.knownOrderIds).toEqual(["1042", "1098", "1089"]);
  });

  it("formats the fixed time line and known-ids line for 2026-12-17 21:39 Asia/Calcutta", () => {
    const prompt = buildSystemPromptWithTime(
      SYSTEM_PROMPT_V3_1T,
      PRACTICE_CALL_TIMEZONE,
      () => PRACTICE_CALL_WALL_NOW_MS,
      buildPracticeCallProbeContext(8).knownOrderIds,
    );
    expect(
      prompt.endsWith(
        "Current local time: Thursday, 17 December 2026, 9:39 PM (Asia/Calcutta).\nOrder numbers mentioned in this call: 1042, 1098, 1089.",
      ),
    ).toBe(true);
  });

  it.runIf(existsSync(TRANSCRIPT_PATH))(
    "matches the GET /sessions transcript file (texts, interrupted flags, ok tool results)",
    () => {
      const raw = JSON.parse(readFileSync(TRANSCRIPT_PATH, "utf8")) as {
        session: { id: string; timezone: string; config: { prompt_version: string } };
        transcript: Array<{
          turn_id: number;
          role: "user" | "agent";
          text: string;
          interrupted: boolean;
          tool_calls: Array<{ result: unknown; ok: boolean }>;
        }>;
      };
      expect(raw.session.timezone).toBe(PRACTICE_CALL_TIMEZONE);
      expect(raw.session.config.prompt_version).toBe("voice-v3.1");
      for (const turn of PRACTICE_CALL_TURNS) {
        const user = raw.transcript.find((r) => r.turn_id === turn.turnId && r.role === "user")!;
        const agent = raw.transcript.find((r) => r.turn_id === turn.turnId && r.role === "agent")!;
        expect(user.text).toBe(turn.userText);
        expect(agent.text).toBe(turn.agentText);
        expect(agent.interrupted).toBe(turn.interrupted);
        expect(agent.tool_calls.filter((c) => c.ok).map((c) => c.result)).toEqual(turn.toolResults);
      }
    },
  );
});

describe("T5: assistantTextOverride option of buildPracticeCallProbeContext", () => {
  const clean = "Your first order, 1042, is in transit and should arrive tomorrow by 6 PM.";

  it("replaces only the assistant text of the given turn", () => {
    const plain = buildPracticeCallProbeContext(9);
    const ctx = buildPracticeCallProbeContext(9, "Can you check it again to be sure?", {
      assistantTextOverride: { turnId: 8, text: clean },
    });
    expect(ctx.userText).toBe("Can you check it again to be sure?");
    expect(ctx.history).toHaveLength(16);
    expect(ctx.history.slice(0, 15)).toEqual(plain.history.slice(0, 15));
    expect(ctx.history[15]).toEqual({ role: "assistant", content: clean });
    expect(ctx.history.some((m) => m.content?.includes("I need to check order 1042"))).toBe(false);
    expect(ctx.knownOrderIds).toEqual(plain.knownOrderIds);
  });

  it("rejects a turn that is not before the probe turn, or that does not exist", () => {
    expect(() =>
      buildPracticeCallProbeContext(8, undefined, { assistantTextOverride: { turnId: 8, text: clean } }),
    ).toThrow(/not before probe turn 8/);
    expect(() =>
      buildPracticeCallProbeContext(9, undefined, { assistantTextOverride: { turnId: 99, text: clean } }),
    ).toThrow(/no turn 99/);
  });
});

describe("T7: includeToolMessages option (candidate E)", () => {
  const toolPair = (turnId: number, orderId: string) => {
    const turn = PRACTICE_CALL_TURNS.find((t) => t.turnId === turnId)!;
    return [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: `call_t${turnId}_0`,
            type: "function",
            function: { name: "get_order_status", arguments: JSON.stringify({ order_id: orderId }) },
          },
        ],
      },
      { role: "tool", tool_call_id: `call_t${turnId}_0`, content: JSON.stringify(turn.toolResults[0]) },
    ];
  };
  const turnMsgs = (turnId: number, orderId?: string, agentText?: string) => {
    const turn = PRACTICE_CALL_TURNS.find((t) => t.turnId === turnId)!;
    return [
      { role: "user", content: turn.userText },
      ...(orderId !== undefined ? toolPair(turnId, orderId) : []),
      { role: "assistant", content: agentText ?? turn.agentText },
    ];
  };

  it("T8: inserts the tool messages of turns 1, 2, 3, 6 and 7 before their assistant text", () => {
    const ctx = buildPracticeCallProbeContext(8, undefined, { includeToolMessages: true });
    expect(ctx.history).toEqual([
      ...turnMsgs(1, "1042"),
      ...turnMsgs(2, "1042"),
      ...turnMsgs(3, "1042"),
      ...turnMsgs(4),
      ...turnMsgs(5),
      ...turnMsgs(6, "1098"),
      ...turnMsgs(7, "1089"),
    ]);
    expect(ctx.history).toHaveLength(24);
    expect(ctx.knownOrderIds).toEqual(buildPracticeCallProbeContext(8).knownOrderIds);
  });

  it("T11: turn 8 (no tool call) keeps only its replaced assistant text", () => {
    const clean = "Your first order, 1042, is in transit and should arrive tomorrow by 6 PM.";
    const ctx = buildPracticeCallProbeContext(9, "Can you check it again to be sure?", {
      includeToolMessages: true,
      assistantTextOverride: { turnId: 8, text: clean },
    });
    expect(ctx.history).toHaveLength(26);
    expect(ctx.history.slice(-2)).toEqual(turnMsgs(8, undefined, clean));
  });

  it("without the option, the history has no tool messages", () => {
    const ctx = buildPracticeCallProbeContext(9);
    expect(ctx.history.every((m) => m.role !== "tool" && !("tool_calls" in m))).toBe(true);
  });

  it.runIf(existsSync(TRANSCRIPT_PATH))(
    "uses the order_id and result that the runtime recorded in call 9e56d523",
    () => {
      const transcript = JSON.parse(readFileSync(TRANSCRIPT_PATH, "utf8")) as {
        transcript: Array<{
          turn_id: number;
          role: string;
          tool_calls?: Array<{ name: string; args: unknown; result: unknown; ok: boolean }>;
        }>;
      };
      const ctx = buildPracticeCallProbeContext(10, undefined, { includeToolMessages: true });
      const calls = ctx.history.flatMap((m) =>
        "tool_calls" in m ? m.tool_calls.map((c) => JSON.parse(c.function.arguments)) : [],
      );
      const results = ctx.history.flatMap((m) => (m.role === "tool" ? [JSON.parse(m.content)] : []));
      const recorded = transcript.transcript
        .filter((t) => t.role === "agent" && t.turn_id < 10)
        .flatMap((t) => (t.tool_calls ?? []).filter((c) => c.ok));
      expect(recorded.every((c) => c.name === "get_order_status")).toBe(true);
      expect(calls).toEqual(recorded.map((c) => c.args));
      expect(results).toEqual(recorded.map((c) => c.result));
    },
  );
});
