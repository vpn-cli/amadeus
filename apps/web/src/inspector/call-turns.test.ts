// @vitest-environment node
import { GetSessionResponseSchema, TurnMetricsEventSchema } from "@amadeus/protocol";
import { describe, expect, it } from "vitest";
import { buildTurnWaterfall } from "../waterfall/turn-waterfall.js";
import { buildInspectorCall, storedMetricsToEvent, type InspectorTurn } from "./call-turns.js";
import {
  INSPECTOR_EMPTY_SESSION,
  INSPECTOR_SESSION,
  INSPECTOR_SESSION_ID,
  INSPECTOR_STARTED_AT,
} from "./fixtures.js";

function turnOf(turns: readonly InspectorTurn[], id: number): InspectorTurn {
  const found = turns.filter((t) => t.turnId === id);
  expect(found, `exactly 1 turn with the ID ${id}`).toHaveLength(1);
  return found[0] as InspectorTurn;
}

function stagesOf(turn: InspectorTurn): string[] {
  return (turn.waterfall?.bars ?? []).map((b) => b.stage);
}

describe("fixtures of the call inspector", () => {
  it("INSPECTOR_SESSION is a valid GET /sessions/:id response", () => {
    expect(GetSessionResponseSchema.parse(INSPECTOR_SESSION)).toEqual(INSPECTOR_SESSION);
  });

  it("INSPECTOR_EMPTY_SESSION is a valid GET /sessions/:id response", () => {
    expect(GetSessionResponseSchema.parse(INSPECTOR_EMPTY_SESSION)).toEqual(INSPECTOR_EMPTY_SESSION);
  });

  it("INSPECTOR_SESSION has the session values of the plan", () => {
    expect(INSPECTOR_SESSION_ID).toBe("11111111-1111-4111-8111-111111111111");
    expect(INSPECTOR_STARTED_AT).toBe(1767225600000);
    expect(INSPECTOR_SESSION.session).toEqual({
      id: INSPECTOR_SESSION_ID,
      started_at: INSPECTOR_STARTED_AT,
      ended_at: INSPECTOR_STARTED_AT + 65432,
      end_reason: "user_end_call",
      timezone: "Europe/Berlin",
      config: {},
    });
    expect("summary" in INSPECTOR_SESSION).toBe(false);
    expect(INSPECTOR_SESSION.transcript).toHaveLength(8);
    expect(INSPECTOR_SESSION.metrics.map((m) => m.turn_id)).toEqual([1, 2, 3, 4, 5]);
    expect(INSPECTOR_SESSION.errors.map((e) => [e.turn_id, e.code])).toEqual([
      [4, "llm_timeout"],
      [null, "slow_client"],
      [6, "stt_closed"],
    ]);
    const created = INSPECTOR_SESSION.transcript.map((t) => t.created_at);
    for (let i = 1; i < created.length; i += 1) {
      expect(created[i]).toBeGreaterThan(created[i - 1] as number);
    }
  });

  it("INSPECTOR_EMPTY_SESSION has no turn", () => {
    expect(INSPECTOR_EMPTY_SESSION.session.id).toBe("22222222-2222-4222-8222-222222222222");
    expect(INSPECTOR_EMPTY_SESSION.session.ended_at).toBeNull();
    expect(INSPECTOR_EMPTY_SESSION.session.end_reason).toBeNull();
    expect(INSPECTOR_EMPTY_SESSION.transcript).toEqual([]);
    expect(INSPECTOR_EMPTY_SESSION.metrics).toEqual([]);
    expect(INSPECTOR_EMPTY_SESSION.errors).toEqual([]);
  });
});

describe("buildInspectorCall", () => {
  const call = buildInspectorCall(INSPECTOR_SESSION);

  it("makes one turn for each turn ID of the transcript, the metrics and the errors, in ascending order", () => {
    expect(call.turns.map((t) => t.turnId)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("turn 1: a plain turn", () => {
    const t = turnOf(call.turns, 1);
    expect(t.user?.role).toBe("user");
    expect(t.user?.text).toBe("Is the shop open today?");
    expect(t.agent?.role).toBe("agent");
    expect(t.agent?.kind).toBe("reply");
    expect(t.agent?.text).toBe("Yes. The shop is open until 6 pm.");
    expect(t.toolCalls).toHaveLength(0);
    expect(t.metrics?.outcome).toBe("ok");
    expect(t.interrupted).toBe(false);
    expect(t.waterfall?.scaleMs).toBe(1191);
    expect(stagesOf(t)).toEqual(["vad_end", "stt_final", "llm_first_token", "first_sentence", "tts_first_audio", "total"]);
    expect(t.errors).toHaveLength(0);
  });

  it("turn 2: a turn with 2 tool calls", () => {
    const t = turnOf(call.turns, 2);
    expect(t.toolCalls.map((c) => c.name)).toEqual(["get_order_status", "search_help"]);
    expect(t.toolCalls[0]).toEqual({
      name: "get_order_status",
      args: { order_id: "1042" },
      result: { order_id: "1042", status: "shipped", eta: "Friday" },
      ok: true,
      duration_ms: 12.5,
    });
    expect(t.toolCalls[1]).toEqual({
      name: "search_help",
      args: { query: "delivery times" },
      result: { error: "timeout" },
      ok: false,
      duration_ms: 3000,
    });
    expect(t.waterfall?.scaleMs).toBe(1473.5);
    expect(stagesOf(t)).toEqual([
      "vad_end",
      "stt_final",
      "llm_first_token",
      "ack_audio",
      "tool",
      "first_sentence",
      "tts_first_audio",
      "total",
    ]);
  });

  it("turn 3: an interrupted turn", () => {
    const t = turnOf(call.turns, 3);
    expect(t.interrupted).toBe(true);
    expect(t.waterfall?.interrupted).toBe(true);
    expect(t.waterfall?.bars).toHaveLength(7);
    expect(stagesOf(t).at(-1)).toBe("detect_to_stop");
    expect(t.waterfall?.scaleMs).toBe(916);
    expect(t.agent?.spoken_text).toBe("You can return an item in 30 days.");
    expect(t.agent?.played_ms).toBe(1840);
    expect(t.agent?.heard_estimated).toBe(true);
  });

  it("turn 4: a failed turn with an agent clip and one error", () => {
    const t = turnOf(call.turns, 4);
    expect(t.agent?.kind).toBe("clip");
    expect(t.metrics?.outcome).toBe("failed");
    expect(stagesOf(t)).toEqual(["vad_end", "stt_final"]);
    expect(t.waterfall?.scaleMs).toBe(660);
    expect(t.errors.map((e) => e.code)).toEqual(["llm_timeout"]);
    expect(t.interrupted).toBe(false);
  });

  it("turn 5: only a metrics row with no stage time", () => {
    const t = turnOf(call.turns, 5);
    expect(t.user).toBeNull();
    expect(t.agent).toBeNull();
    expect(t.metrics?.outcome).toBe("aborted");
    expect(t.waterfall?.bars).toHaveLength(0);
    expect(t.waterfall?.scaleMs).toBe(0);
    expect(t.errors).toHaveLength(0);
  });

  it("turn 6: only an error", () => {
    const t = turnOf(call.turns, 6);
    expect(t.user).toBeNull();
    expect(t.agent).toBeNull();
    expect(t.metrics).toBeNull();
    expect(t.waterfall).toBeNull();
    expect(t.interrupted).toBe(false);
    expect(t.errors.map((e) => e.code)).toEqual(["stt_closed"]);
  });

  it("puts the errors with turn_id null in callErrors", () => {
    expect(call.callErrors.map((e) => e.code)).toEqual(["slow_client"]);
  });

  it("uses buildTurnWaterfall on the stored metrics row", () => {
    for (const t of call.turns) {
      if (t.metrics === null) {
        continue;
      }
      expect(t.waterfall).toEqual(buildTurnWaterfall(storedMetricsToEvent(t.metrics, t.interrupted)));
    }
  });

  it("gives 0 turns and 0 call errors for INSPECTOR_EMPTY_SESSION", () => {
    const empty = buildInspectorCall(INSPECTOR_EMPTY_SESSION);
    expect(empty.turns).toHaveLength(0);
    expect(empty.callErrors).toHaveLength(0);
  });

  it("uses the first user item, the first agent item and the last metrics row of a turn", () => {
    const base = INSPECTOR_SESSION;
    const first = base.transcript[0]!;
    const row = base.metrics[0]!;
    const data = {
      ...base,
      transcript: [
        { ...first, text: "first user" },
        { ...first, role: "agent" as const, text: "first agent", interrupted: true },
        { ...first, text: "second user" },
        { ...first, role: "agent" as const, text: "second agent", tool_calls: [{ name: "t2", args: null, result: null, ok: true, duration_ms: 1 }] },
      ],
      metrics: [
        { ...row, outcome: "ok" as const },
        { ...row, outcome: "fallback" as const },
      ],
      errors: [],
    };
    const t = turnOf(buildInspectorCall(data).turns, first.turn_id);
    expect(t.user?.text).toBe("first user");
    expect(t.agent?.text).toBe("first agent");
    expect(t.toolCalls.map((c) => c.name)).toEqual(["t2"]);
    expect(t.metrics?.outcome).toBe("fallback");
    expect(t.interrupted).toBe(true);
    expect(t.waterfall?.interrupted).toBe(true);
  });
});

describe("storedMetricsToEvent", () => {
  it("gives a turn_metrics event that the protocol schema accepts", () => {
    const row = INSPECTOR_SESSION.metrics[0]!;
    const event = storedMetricsToEvent(row, true);
    expect(event.type).toBe("turn_metrics");
    expect(event.interrupted).toBe(true);
    expect(TurnMetricsEventSchema.parse(event)).toEqual(event);
    expect(event).toEqual({ type: "turn_metrics", ...row, interrupted: true });
    expect(storedMetricsToEvent(row, false).interrupted).toBe(false);
  });
});
