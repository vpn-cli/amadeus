import { describe, expect, it } from "vitest";
import { ev, makeContext } from "./__test__/builders.js";
import { DEFAULT_SESSION_CONFIG } from "./config.js";
import { reduceWithState } from "./emit-state.js";

describe("reduceWithState (DESIGN §3.2 R12, N7)", () => {
  it("does not emit send_state when state name does not change", () => {
    const ctx = makeContext({ state: "IDLE" });
    const res = reduceWithState(
      ctx,
      ev.sessionStart({ at: 100 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("IDLE");
    expect(res.effects).toEqual([{ type: "start_prewarm" }]);
  });

  it("appends send_state after transition effects for non-ENDED state changes (IDLE -> LISTENING)", () => {
    const ctx = makeContext({ state: "IDLE", timezone: "UTC", prewarming: true });
    const res = reduceWithState(ctx, ev.prewarmDone(200), DEFAULT_SESSION_CONFIG);
    expect(res.state.state).toBe("LISTENING");
    expect(res.effects).toEqual([
      { type: "send_session_ready", sessionId: "sess-test", timezone: "UTC" },
      { type: "schedule_timeout", key: "silence", delayMs: 120_000, gen: 1 },
      { type: "schedule_timeout", key: "max_call", delayMs: 600_000, gen: 1 },
      { type: "send_state", state: "LISTENING" },
    ]);
  });

  it("appends send_state for LISTENING -> THINKING", () => {
    const ctx = makeContext({
      state: "LISTENING",
      captureTurnId: 1,
      captureOrigin: "listening",
      finalizeAt: 500,
      speechInProgress: false,
      sttTurnOpen: true,
      timerGen: { stt_final: 1, max_call: 1 },
    });
    const res = reduceWithState(
      ctx,
      ev.sttFinal({ turnId: 1, text: "hello", at: 600 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("THINKING");
    expect(res.effects.at(-1)).toEqual({ type: "send_state", state: "THINKING" });
  });

  it("inserts send_state(ENDED) immediately before send_call_ended on PREWARM_FAILED (error -> state(ENDED) -> call_ended -> close)", () => {
    const ctx = makeContext({ state: "IDLE", prewarming: true });
    const res = reduceWithState(
      ctx,
      ev.prewarmFailed({ stage: "stt", code: "connect_failed", message: "boom", at: 300 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("ENDED");
    expect(res.silentEnd).toBeUndefined();
    expect(res.effects.map((e) => e.type)).toEqual([
      "log",
      "send_error",
      "persist_error",
      "persist_session_end",
      "send_state",
      "send_call_ended",
      "close_ws",
    ]);
    expect(res.effects[4]).toEqual({ type: "send_state", state: "ENDED" });
  });

  it("emits zero send_state effects when silentEnd is true (protocol mismatch)", () => {
    const ctx = makeContext({ state: "IDLE" });
    const res = reduceWithState(
      ctx,
      ev.sessionStart({ protocolVersion: 2, at: 100 }),
      DEFAULT_SESSION_CONFIG,
    );
    expect(res.state.state).toBe("ENDED");
    expect(res.silentEnd).toBe(true);
    expect(res.effects.some((e) => e.type === "send_state")).toBe(false);
    expect(res.effects.some((e) => e.type === "send_call_ended")).toBe(false);
    expect(res.effects.map((e) => e.type)).toEqual([
      "log",
      "send_error",
      "persist_error",
      "persist_session_end",
      "close_ws",
    ]);
  });

  it("emits zero send_state effects when silentEnd is true on bad_sequence MIC_FRAME in IDLE", () => {
    const ctx = makeContext({ state: "IDLE" });
    const res = reduceWithState(ctx, ev.micFrame(640, 100), DEFAULT_SESSION_CONFIG);
    expect(res.state.state).toBe("ENDED");
    expect(res.silentEnd).toBe(true);
    expect(res.effects.some((e) => e.type === "send_state")).toBe(false);
    expect(res.effects.at(-1)).toEqual({ type: "close_ws", code: 1002 });
  });
});
