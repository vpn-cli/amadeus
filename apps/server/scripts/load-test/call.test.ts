// Locked test of subtask S3 (run 20261224-0930-loadtest). The verifier wrote it before the code.
// Each time is an argument: the test uses no clock and no timer.
import { ClientJsonEventSchema, type ServerJsonEvent, type TurnMetricsEvent, encodeAgentAudioFrame } from "@amadeus/protocol";
import { describe, expect, it } from "vitest";
import { type CallAction, MAX_FRAMES_PER_POLL, PCM_24K_BYTES_PER_MS, SEND_TIME_SLOTS, SimulatedCall, type SimulatedCallOptions } from "./call.js";

function frameOf(value: number): Uint8Array {
  return new Uint8Array(640).fill(value);
}
const FRAMES: readonly Uint8Array[] = [frameOf(11), frameOf(22), frameOf(33)];
const OPTIONS: SimulatedCallOptions = { frames: FRAMES, fixtureOffset: 1, epochMs: 0, phaseMs: 5, readyTimeoutMs: 5000 };

const SESSION_READY: ServerJsonEvent = { type: "session_ready", session_id: "s-1", protocol_version: 1, timezone: "UTC" };
const ERROR_EVENT: ServerJsonEvent = { type: "error", code: "test_error", stage: "vad", message: "a test error", recoverable: true };

/** Each send_json action must be a valid client event. */
function checked(actions: CallAction[]): CallAction[] {
  for (const action of actions) {
    if (action.type === "send_json") {
      const parsed = ClientJsonEventSchema.safeParse(action.event);
      expect(parsed.success, JSON.stringify(action.event)).toBe(true);
    }
  }
  return actions;
}
function sentFrames(actions: CallAction[]): Uint8Array[] {
  const frames: Uint8Array[] = [];
  for (const action of checked(actions)) if (action.type === "send_frame") frames.push(action.frame);
  return frames;
}
function sentEvents(actions: CallAction[]): unknown[] {
  const events: unknown[] = [];
  for (const action of checked(actions)) if (action.type === "send_json") events.push(action.event);
  return events;
}

function metrics(turnId: number, overrides: Partial<TurnMetricsEvent> = {}): ServerJsonEvent {
  return {
    type: "turn_metrics",
    turn_id: turnId,
    t0_seq: null,
    vad_end_ms: null,
    stt_final_ms: null,
    llm_first_token_ms: null,
    first_sentence_ms: null,
    tool_ms: null,
    first_sentence_start_ms: null,
    tool_start_ms: null,
    ack_audio_ms: null,
    tts_first_audio_ms: null,
    total_ms: null,
    total_client_ms: null,
    client_latency_source: null,
    detect_to_stop_ms: null,
    llm_provider: null,
    outcome: "ok",
    interrupted: false,
    ...overrides,
  };
}
function audio(turnId: number, seq: number, payloadBytes: number): Uint8Array {
  return encodeAgentAudioFrame({ kind: 1, version: 1, turn_id: turnId, seq }, new Uint8Array(payloadBytes));
}

/** A ready call that sent the mic frames 0, 1 and 2 at 225, 245 and 265. */
function streamingCall(): SimulatedCall {
  const call = new SimulatedCall(OPTIONS);
  checked(call.onOpen(100));
  checked(call.onJson(SESSION_READY, 210));
  expect(sentFrames(call.poll(225))).toHaveLength(1);
  expect(sentFrames(call.poll(245))).toHaveLength(1);
  expect(sentFrames(call.poll(265))).toHaveLength(1);
  return call;
}

/** streamingCall with an open window and one reply turn of 2 frames of 960 B. */
function callWithTurn(): SimulatedCall {
  const call = streamingCall();
  call.openWindow(270);
  checked(call.onJson({ type: "audio_start", turn_id: 1, kind: "reply", seq: 0 }, 1000));
  checked(call.onBinary(audio(1, 0, 960), 1001));
  checked(call.onBinary(audio(1, 1, 960), 1002));
  checked(call.onJson({ type: "agent_audio_end", turn_id: 1, total_bytes: 1920 }, 1003));
  return call;
}

describe("constants", () => {
  it("has the values of the interface", () => {
    expect(MAX_FRAMES_PER_POLL).toBe(5);
    expect(SEND_TIME_SLOTS).toBe(4096);
    expect(PCM_24K_BYTES_PER_MS).toBe(48);
  });
});

describe("SimulatedCall: start and frame schedule", () => {
  it("sends session_start on open and no frame before session_ready", () => {
    const call = new SimulatedCall(OPTIONS);
    expect(checked(call.onOpen(100))).toEqual([
      { type: "send_json", event: { type: "session_start", timezone: "UTC", protocol_version: 1 } },
    ]);
    expect(call.poll(200)).toEqual([]);
    expect(call.isReady).toBe(false);
    expect(call.framesSent).toBe(0);
  });

  it("sends the frames on the 20 ms grid of the call, from the fixture offset", () => {
    const call = new SimulatedCall(OPTIONS);
    checked(call.onOpen(100));
    checked(call.onJson(SESSION_READY, 210));
    expect(call.isReady).toBe(true);
    expect(sentFrames(call.poll(224))).toEqual([]);
    expect(sentFrames(call.poll(225))).toEqual([FRAMES[1]]);
    expect(sentFrames(call.poll(245))).toEqual([FRAMES[2]]);
    expect(sentFrames(call.poll(265))).toEqual([FRAMES[0]]);
    expect(call.framesSent).toBe(3);
  });

  it("sends a maximum of 5 frames in one poll and records the lateness in the window", () => {
    const call = streamingCall();
    call.openWindow(270);
    expect(sentFrames(call.poll(400))).toHaveLength(5);
    expect(sentFrames(call.poll(400))).toHaveLength(1);
    expect(sentFrames(call.poll(400))).toHaveLength(0);
    expect(call.framesSent).toBe(9);
    call.closeWindow(401);
    expect(call.windowData().sendLatenessMs).toEqual([115, 95, 75, 55, 35, 15]);
  });
});

describe("SimulatedCall: ready rule", () => {
  it("is ready if session_ready arrives 5000 ms after open", () => {
    const call = new SimulatedCall(OPTIONS);
    checked(call.onOpen(0));
    checked(call.onJson(SESSION_READY, 5000));
    call.openWindow(6000);
    call.closeWindow(7000);
    expect(call.windowData().ready).toBe(true);
  });

  it("is not ready if session_ready arrives 5001 ms after open", () => {
    const call = new SimulatedCall(OPTIONS);
    checked(call.onOpen(0));
    checked(call.onJson(SESSION_READY, 5001));
    call.openWindow(6000);
    call.closeWindow(7000);
    expect(call.windowData().ready).toBe(false);
  });

  it("is not ready and sends no frame with no session_ready", () => {
    const call = new SimulatedCall(OPTIONS);
    checked(call.onOpen(0));
    call.openWindow(6000);
    expect(sentFrames(call.poll(6500))).toEqual([]);
    call.closeWindow(7000);
    expect(call.windowData().ready).toBe(false);
    expect(call.windowData().sendLatenessMs).toEqual([]);
  });
});

describe("SimulatedCall: agent audio and turns", () => {
  it("sends playback_done one time, at the end of the audio", () => {
    const call = callWithTurn();
    expect(sentEvents(call.poll(1040))).toEqual([]);
    expect(sentEvents(call.poll(1041))).toEqual([{ type: "playback_done", turn_id: 1, played_ms: 40 }]);
    expect(sentEvents(call.poll(1100))).toEqual([]);
    expect(sentEvents(call.poll(2000))).toEqual([]);
  });

  it("records the turn and the response time from frame t0_seq", () => {
    const call = callWithTurn();
    checked(call.onJson(metrics(1, { t0_seq: 2, total_ms: 700, vad_end_ms: 580, outcome: "ok" }), 1050));
    call.closeWindow(1060);
    const data = call.windowData();
    expect(data.turns).toBe(1);
    expect(data.turnsOk).toBe(1);
    expect(data.responseMs).toEqual([736]);
    expect(data.totalMs).toEqual([700]);
    expect(data.vadEndMs).toEqual([580]);
    expect(data.errorEvents).toBe(0);
    expect(data.audioDefects).toBe(0);
    expect(data.ready).toBe(true);
    expect(data.openAtEnd).toBe(true);
  });

  it("counts a failed turn but not as ok", () => {
    const call = callWithTurn();
    checked(call.onJson(metrics(1, { t0_seq: 2, total_ms: 700, vad_end_ms: 580, outcome: "ok" }), 1050));
    checked(call.onJson(metrics(2, { outcome: "failed" }), 1070));
    call.closeWindow(1080);
    const data = call.windowData();
    expect(data.turns).toBe(2);
    expect(data.turnsOk).toBe(1);
    expect(data.responseMs).toEqual([736]);
  });

  it("gives no response time for a frame that was not sent", () => {
    const call = callWithTurn();
    checked(call.onJson(metrics(1, { t0_seq: 99, outcome: "ok" }), 1050));
    call.closeWindow(1060);
    expect(call.windowData().turns).toBe(1);
    expect(call.windowData().responseMs).toEqual([]);
  });

  it("ignores turn_metrics before openWindow and after closeWindow", () => {
    const call = streamingCall();
    checked(call.onJson(metrics(1, { total_ms: 700, vad_end_ms: 580 }), 300));
    call.openWindow(400);
    call.closeWindow(500);
    checked(call.onJson(metrics(2, { total_ms: 700, vad_end_ms: 580 }), 600));
    const data = call.windowData();
    expect(data.turns).toBe(0);
    expect(data.turnsOk).toBe(0);
    expect(data.totalMs).toEqual([]);
    expect(data.vadEndMs).toEqual([]);
  });
});

describe("SimulatedCall: audio defects", () => {
  function defectsAfter(steps: (call: SimulatedCall) => void): number {
    const call = streamingCall();
    call.openWindow(270);
    steps(call);
    call.closeWindow(5000);
    return call.windowData().audioDefects;
  }

  it("counts a seq gap", () => {
    expect(
      defectsAfter((call) => {
        call.onJson({ type: "audio_start", turn_id: 1, kind: "reply", seq: 0 }, 1000);
        call.onBinary(audio(1, 0, 960), 1001);
        call.onBinary(audio(1, 2, 960), 1002);
      }),
    ).toBe(1);
  });

  it("counts a total_bytes that is not the received bytes", () => {
    expect(
      defectsAfter((call) => {
        call.onJson({ type: "audio_start", turn_id: 1, kind: "reply", seq: 0 }, 1000);
        call.onBinary(audio(1, 0, 960), 1001);
        call.onJson({ type: "agent_audio_end", turn_id: 1, total_bytes: 1000 }, 1002);
      }),
    ).toBe(1);
  });

  it("counts a frame for a turn with no audio_start", () => {
    expect(defectsAfter((call) => call.onBinary(audio(5, 0, 960), 1001))).toBe(1);
  });

  it("counts a frame that does not decode", () => {
    expect(defectsAfter((call) => call.onBinary(new Uint8Array([1, 1, 0, 0, 0]), 1001))).toBe(1);
  });

  it("counts no defect for correct audio", () => {
    expect(
      defectsAfter((call) => {
        call.onJson({ type: "audio_start", turn_id: 1, kind: "ack", seq: 0 }, 1000);
        call.onBinary(audio(1, 0, 960), 1001);
        call.onJson({ type: "audio_start", turn_id: 1, kind: "reply", seq: 1 }, 1100);
        call.onBinary(audio(1, 1, 960), 1101);
        call.onJson({ type: "agent_audio_end", turn_id: 1, total_bytes: 1920 }, 1102);
      }),
    ).toBe(0);
  });
});

describe("SimulatedCall: errors and the end of the window", () => {
  it("counts an error event, a bad message and a socket error", () => {
    const call = streamingCall();
    checked(call.onJson(ERROR_EVENT, 300));
    call.onBadMessage(301);
    call.onSocketError(302);
    call.closeWindow(400);
    expect(call.windowData().errorEvents).toBe(3);
    expect(call.windowData().openAtEnd).toBe(false);
  });

  it("is not open at the end after a socket error or a close", () => {
    const withError = streamingCall();
    withError.openWindow(270);
    withError.onSocketError(300);
    withError.closeWindow(400);
    expect(withError.windowData().openAtEnd).toBe(false);

    const closed = streamingCall();
    closed.openWindow(270);
    closed.onClose(300);
    expect(closed.isClosed).toBe(true);
    expect(sentFrames(closed.poll(1000))).toEqual([]);
    closed.closeWindow(400);
    expect(closed.windowData().openAtEnd).toBe(false);
  });

  it("is open at the end with no problem", () => {
    const call = streamingCall();
    call.openWindow(270);
    call.closeWindow(400);
    expect(call.windowData().openAtEnd).toBe(true);
    expect(call.windowData().errorEvents).toBe(0);
  });

  it("does not change the window data after closeWindow", () => {
    const call = streamingCall();
    call.openWindow(270);
    call.closeWindow(400);
    const before = call.windowData();
    checked(call.onJson(ERROR_EVENT, 500));
    call.onBadMessage(501);
    call.onBinary(new Uint8Array([1, 2, 3, 4, 5]), 502);
    call.poll(600);
    call.onClose(700);
    expect(call.windowData()).toEqual(before);
  });
});

describe("SimulatedCall: endCall", () => {
  it("sends end_call one time and stops the stream", () => {
    const call = streamingCall();
    expect(checked(call.endCall(300))).toEqual([{ type: "send_json", event: { type: "end_call" } }]);
    expect(sentFrames(call.poll(1000))).toEqual([]);
  });

  it("sends nothing after the close", () => {
    const call = streamingCall();
    call.onClose(300);
    expect(call.endCall(301)).toEqual([]);
  });

  it("gives no action for other server events", () => {
    const call = streamingCall();
    expect(call.onJson({ type: "state", state: "LISTENING" }, 300)).toEqual([]);
    expect(call.onJson({ type: "transcript_final", text: "hello", turn_id: 1 }, 301)).toEqual([]);
  });
});
