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
    expect(ctx.history.some((m) => m.content.includes("I need to check order 1042"))).toBe(false);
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
