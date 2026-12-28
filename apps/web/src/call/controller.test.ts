import {
  AGENT_AUDIO_KIND,
  MIC_FRAME_BYTES,
  PROTOCOL_VERSION,
  encodeAgentAudioFrame,
} from "@amadeus/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CreateMicVadDetectorOptions } from "../audio/vad-detector.js";
import { COST_KNOWN } from "../components/CallCost.fixtures.js";
import type { CallCostBody } from "../components/call-cost.js";
import { VoiceCallController, resolveInitialMode } from "./controller.js";

vi.mock("@ricky0123/vad-web", () => ({
  MicVAD: {
    new: vi.fn(async () => ({
      start: vi.fn(async () => {}),
      destroy: vi.fn(async () => {}),
    })),
  },
}));

/** The second argument of each cost call of fetch (GET /sessions/<id>/cost). */
const WITH_SIGNAL = { signal: expect.any(AbortSignal) as AbortSignal };

interface MockGainParam {
  value: number;
  cancelScheduledValues: ReturnType<typeof vi.fn>;
  setValueAtTime: ReturnType<typeof vi.fn>;
  linearRampToValueAtTime: ReturnType<typeof vi.fn>;
}

interface MockPort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage: ReturnType<typeof vi.fn>;
}

interface MockAudioContextInstance {
  sampleRate: number;
  currentTime: number;
  state: AudioContextState;
  outputLatency?: number;
  baseLatency?: number;
  destination: Record<string, never>;
  resume: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  audioWorklet: { addModule: ReturnType<typeof vi.fn> };
  createMediaStreamSource: ReturnType<typeof vi.fn>;
  createGain: ReturnType<typeof vi.fn>;
  gains: Array<{ gain: MockGainParam }>;
}

interface MockWorkletNodeInstance {
  name: string;
  port: MockPort;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
}

interface MockWebSocketInstance {
  url: string;
  binaryType: BinaryType;
  readyState: number;
  bufferedAmount: number;
  sent: Array<string | Uint8Array>;
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent<unknown>) => void) | null;
  onerror: ((ev: Event) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}

interface ControllerTestHarness {
  audioContexts: MockAudioContextInstance[];
  workletNodes: MockWorkletNodeInstance[];
  sockets: MockWebSocketInstance[];
  fetchMock: ReturnType<typeof vi.fn>;
}

function setupMocks(): ControllerTestHarness {
  const audioContexts: MockAudioContextInstance[] = [];
  const workletNodes: MockWorkletNodeInstance[] = [];
  const sockets: MockWebSocketInstance[] = [];

  class FakeAudioContext {
    sampleRate: number;
    currentTime = 1.5;
    state: AudioContextState = "suspended";
    outputLatency?: number;
    baseLatency?: number;
    destination = {};
    gains: Array<{ gain: MockGainParam }> = [];
    audioWorklet = {
      addModule: vi.fn().mockResolvedValue(undefined),
    };
    createMediaStreamSource = vi.fn(() => ({
      connect: vi.fn(),
      disconnect: vi.fn(),
    }));
    createGain = vi.fn(() => {
      const gainParam: MockGainParam = {
        value: 1,
        cancelScheduledValues: vi.fn(),
        setValueAtTime: vi.fn((val: number) => {
          gainParam.value = val;
        }),
        linearRampToValueAtTime: vi.fn((val: number) => {
          gainParam.value = val;
        }),
      };
      const gain = {
        gain: gainParam,
        connect: vi.fn(),
        disconnect: vi.fn(),
      };
      this.gains.push(gain);
      return gain;
    });
    resume = vi.fn(async () => {
      this.state = "running";
    });
    close = vi.fn(async () => {
      this.state = "closed";
    });

    constructor(opts?: AudioContextOptions) {
      this.sampleRate = opts?.sampleRate ?? 48000;
      audioContexts.push(this);
    }
  }

  class FakeAudioWorkletNode {
    name: string;
    port: MockPort = {
      onmessage: null,
      postMessage: vi.fn(),
    };
    connect = vi.fn();
    disconnect = vi.fn();

    constructor(_ctx: unknown, name: string) {
      this.name = name;
      workletNodes.push(this);
    }
  }

  class FakeWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    url: string;
    binaryType: BinaryType = "blob";
    readyState = FakeWebSocket.CONNECTING;
    bufferedAmount = 0;
    sent: Array<string | Uint8Array> = [];
    onopen: ((ev: Event) => void) | null = null;
    onmessage: ((ev: MessageEvent<unknown>) => void) | null = null;
    onerror: ((ev: Event) => void) | null = null;
    onclose: ((ev: CloseEvent) => void) | null = null;
    send = vi.fn((data: string | Uint8Array) => {
      this.sent.push(data);
    });
    close = vi.fn((code = 1000, reason = "") => {
      this.readyState = FakeWebSocket.CLOSED;
      this.onclose?.({ code, reason } as CloseEvent);
    });

    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }
  }

  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 201,
    json: async () => ({
      session_id: "11111111-1111-4111-8111-111111111111",
    }),
  });

  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("fetch", fetchMock);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: vi.fn().mockResolvedValue({
        getTracks: () => [{ stop: vi.fn() }],
      }),
    },
  });

  return { audioContexts, workletNodes, sockets, fetchMock };
}

function sendServerJson(ws: MockWebSocketInstance, payload: unknown): void {
  ws.onmessage?.({
    data: JSON.stringify(payload),
  } as MessageEvent<unknown>);
}

function readySocket(ws: MockWebSocketInstance): void {
  ws.readyState = 1;
  ws.onopen?.(new Event("open"));
  sendServerJson(ws, {
    type: "session_ready",
    session_id: "11111111-1111-4111-8111-111111111111",
    protocol_version: PROTOCOL_VERSION,
    timezone: "UTC",
  });
  sendServerJson(ws, { type: "state", state: "LISTENING" });
}

describe("VoiceCallController (agent mode, captions, state)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("defaults to agent mode and parses ?mode=echo from URL search", () => {
    expect(resolveInitialMode("")).toBe("agent");
    expect(resolveInitialMode("?mode=agent")).toBe("agent");
    expect(resolveInitialMode("?mode=echo")).toBe("echo");

    const defaultCtrl = new VoiceCallController();
    expect(defaultCtrl.getSnapshot().mode).toBe("agent");
    expect(defaultCtrl.getSnapshot().echoMode).toBe(false);
    expect(defaultCtrl.getSnapshot().outputMuted).toBe(false);
  });

  it("posts { mode } in POST /sessions for agent and echo modes", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();

    expect(harness.fetchMock).toHaveBeenCalledWith(
      "/sessions",
      expect.objectContaining({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "agent" }),
      }),
    );

    ctrl.endCall();

    ctrl.setMode("echo");
    expect(ctrl.getSnapshot().outputMuted).toBe(true);
    await ctrl.startCall();

    expect(harness.fetchMock).toHaveBeenLastCalledWith(
      "/sessions",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ mode: "echo" }),
      }),
    );
    ctrl.unmount();
  });

  it("handles server state transitions and builds user and agent captions by turn_id and sentence_idx", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    const visitedStates: string[] = [ctrl.getSnapshot().serverState];
    ctrl.subscribe(() => {
      const st = ctrl.getSnapshot().serverState;
      if (visitedStates.at(-1) !== st) {
        visitedStates.push(st);
      }
    });

    await ctrl.startCall();
    const ws = harness.sockets[0]!;
    readySocket(ws);

    sendServerJson(ws, {
      type: "transcript_partial",
      turn_id: 1,
      text: "What is",
    });
    expect(ctrl.getSnapshot().captions).toEqual([
      { kind: "user_partial", id: "partial", turnId: 1, text: "What is" },
    ]);

    // Each new partial replaces the previous partial.
    sendServerJson(ws, {
      type: "transcript_partial",
      turn_id: 1,
      text: "What is my order status",
    });
    expect(ctrl.getSnapshot().captions).toEqual([
      {
        kind: "user_partial",
        id: "partial",
        turnId: 1,
        text: "What is my order status",
      },
    ]);

    // Final replaces the partial.
    sendServerJson(ws, {
      type: "transcript_final",
      turn_id: 1,
      text: "What is my order status?",
    });
    sendServerJson(ws, { type: "state", state: "THINKING" });
    sendServerJson(ws, {
      type: "tool_status",
      turn_id: 1,
      name: "get_order_status",
      phase: "started",
    });
    expect(ctrl.getSnapshot().activeTool).toEqual({
      turnId: 1,
      name: "get_order_status",
      phase: "started",
    });

    // Model ack has sentence_idx 0, reply sentences follow.
    sendServerJson(ws, {
      type: "agent_text",
      turn_id: 1,
      sentence_idx: 0,
      text: "Let me check that for you.",
    });
    sendServerJson(ws, {
      type: "tool_status",
      turn_id: 1,
      name: "get_order_status",
      phase: "succeeded",
    });
    sendServerJson(ws, { type: "state", state: "SPEAKING" });
    sendServerJson(ws, {
      type: "agent_text",
      turn_id: 1,
      sentence_idx: 2,
      text: "It arrives tomorrow.",
    });
    sendServerJson(ws, {
      type: "agent_text",
      turn_id: 1,
      sentence_idx: 1,
      text: "Order 1042 has shipped.",
    });

    expect(ctrl.getSnapshot().activeTool).toBeNull();
    expect(ctrl.getSnapshot().captions).toEqual([
      {
        kind: "user_final",
        id: "user-1",
        turnId: 1,
        text: "What is my order status?",
      },
      {
        kind: "agent",
        id: "agent-1",
        turnId: 1,
        sentences: [
          { idx: 0, text: "Let me check that for you." },
          { idx: 1, text: "Order 1042 has shipped." },
          { idx: 2, text: "It arrives tomorrow." },
        ],
        text: "Let me check that for you. Order 1042 has shipped. It arrives tomorrow.",
        interrupted: false,
      },
    ]);

    sendServerJson(ws, { type: "state", state: "LISTENING" });
    sendServerJson(ws, { type: "call_ended", reason: "user_end_call" });

    expect(visitedStates).toEqual([
      "IDLE",
      "LISTENING",
      "THINKING",
      "SPEAKING",
      "LISTENING",
      "ENDED",
    ]);

    // Ensure captureNode frame sending still works cleanly in agent mode.
    const captureNode = harness.workletNodes.find(
      (n) => n.name === "capture-processor",
    )!;
    captureNode.port.onmessage?.({
      data: { type: "frame", seq: 0, pcm16Le: new Uint8Array(MIC_FRAME_BYTES) },
    } as MessageEvent<unknown>);

    ctrl.unmount();
  });

  it("sends playback_done once per turn_id for reply and clip turns when playedSamples reaches total_bytes / 2", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();

    const ws = harness.sockets[0]!;
    const playbackNode = harness.workletNodes.find(
      (n) => n.name === "playback-processor",
    )!;
    readySocket(ws);

    const emitPlaybackStats = (turnId: number, playedSamples: number) => {
      playbackNode.port.onmessage?.({
        data: {
          type: "stats",
          turnId,
          bufferedSamples: 0,
          playedSamples,
          underruns: 0,
          overflows: 0,
          windowRmsDb: -20,
          maxWindowRmsDb: -18,
        },
      } as MessageEvent<unknown>);
    };

    const sentPlaybackDone = () =>
      ws.sent
        .filter((item): item is string => typeof item === "string")
        .map((raw) => JSON.parse(raw) as { type: string; turn_id?: number; played_ms?: number })
        .filter((ev) => ev.type === "playback_done");

    // Reply turn 1: 4800 bytes => 2400 samples (100 ms).
    sendServerJson(ws, {
      type: "audio_start",
      turn_id: 1,
      kind: "reply",
      seq: 0,
    });
    const pcmFrame = encodeAgentAudioFrame(
      { kind: AGENT_AUDIO_KIND, version: PROTOCOL_VERSION, turn_id: 1, seq: 0 },
      new Uint8Array(960),
    );
    ws.onmessage?.({ data: pcmFrame.buffer.slice(0) } as MessageEvent<unknown>);
    sendServerJson(ws, {
      type: "agent_audio_end",
      turn_id: 1,
      total_bytes: 4800,
    });
    expect(playbackNode.port.postMessage).toHaveBeenCalledWith({
      type: "drain",
      turnId: 1,
    });

    // Advance fake clock while worklet reports < 2400 samples -> must not send yet.
    vi.advanceTimersByTime(50);
    emitPlaybackStats(1, 1200);
    expect(sentPlaybackDone()).toEqual([]);

    // Reaches 2400 samples -> sends playback_done once.
    vi.advanceTimersByTime(50);
    emitPlaybackStats(1, 2400);
    emitPlaybackStats(1, 2400);
    expect(sentPlaybackDone()).toEqual([
      { type: "playback_done", turn_id: 1, played_ms: 100 },
    ]);

    // Clip turn 2: stats reach target before agent_audio_end arrives -> sends upon agent_audio_end.
    sendServerJson(ws, {
      type: "audio_start",
      turn_id: 2,
      kind: "clip",
      seq: 0,
    });
    vi.advanceTimersByTime(80);
    emitPlaybackStats(2, 1920);
    expect(sentPlaybackDone()).toHaveLength(1);

    sendServerJson(ws, {
      type: "agent_audio_end",
      turn_id: 2,
      total_bytes: 3840,
    });
    expect(sentPlaybackDone()).toEqual([
      { type: "playback_done", turn_id: 1, played_ms: 100 },
      { type: "playback_done", turn_id: 2, played_ms: 80 },
    ]);

    ctrl.unmount();
  });

  it("shows 'Couldn't connect' on call_ended(internal_error) before session_ready and preserves call on recoverable error (Q5)", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();

    await ctrl.startCall();
    const ws1 = harness.sockets[0]!;
    ws1.readyState = 1;
    ws1.onopen?.(new Event("open"));

    sendServerJson(ws1, {
      type: "error",
      code: "internal_error",
      stage: "session",
      message: "Prewarm timed out",
      recoverable: false,
    });
    sendServerJson(ws1, { type: "state", state: "ENDED" });
    sendServerJson(ws1, { type: "call_ended", reason: "internal_error" });
    ws1.close(1011, "internal_error");

    expect(ctrl.getSnapshot().errorMessage).toBe("Couldn't connect");
    expect(ctrl.getSnapshot().errorRecoverable).toBe(false);
    expect(ctrl.getSnapshot().endReason).toBe("internal_error");
    expect(ctrl.getSnapshot().connectionStatus).toBe("disconnected");

    // Second call: recoverable error displays banner while call continues.
    await ctrl.startCall();
    const ws2 = harness.sockets[1]!;
    readySocket(ws2);

    sendServerJson(ws2, {
      type: "error",
      code: "stt_timeout",
      stage: "stt",
      message: "Finalize timed out",
      recoverable: true,
    });
    expect(ctrl.getSnapshot().errorMessage).toBe("stt_timeout: Finalize timed out");
    expect(ctrl.getSnapshot().errorRecoverable).toBe(true);
    expect(ctrl.getSnapshot().connectionStatus).toBe("connected");

    ctrl.dismissError();
    expect(ctrl.getSnapshot().errorMessage).toBeNull();
    expect(ctrl.getSnapshot().connectionStatus).toBe("connected");

    ctrl.unmount();
  });

  it("computes total_client_ms from sentAtMs[t0_seq] and reply audio_start anchor with outputLatency/baseLatency (Q7)", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();

    const ws = harness.sockets[0]!;
    const captureNode = harness.workletNodes.find(
      (n) => n.name === "capture-processor",
    )!;
    const playbackCtx = harness.audioContexts[1]!;
    playbackCtx.outputLatency = 0.025; // 25 ms

    // Pre-ready frame (worklet seq 0) is dropped and must not shift sentSeq 0.
    captureNode.port.onmessage?.({
      data: { type: "frame", seq: 0, pcm16Le: new Uint8Array(MIC_FRAME_BYTES) },
    } as MessageEvent<unknown>);

    readySocket(ws);

    vi.setSystemTime(1000);
    // Send frame seq 0 (worklet seq 1) at t = 1000, frame seq 1 (worklet seq 2) at t = 1020.
    captureNode.port.onmessage?.({
      data: { type: "frame", seq: 1, pcm16Le: new Uint8Array(MIC_FRAME_BYTES) },
    } as MessageEvent<unknown>);
    vi.advanceTimersByTime(20);
    captureNode.port.onmessage?.({
      data: { type: "frame", seq: 2, pcm16Le: new Uint8Array(MIC_FRAME_BYTES) },
    } as MessageEvent<unknown>);

    // Ack clip starts at seq 0 -> must NOT anchor t1_client.
    vi.advanceTimersByTime(100);
    sendServerJson(ws, { type: "audio_start", turn_id: 1, kind: "ack", seq: 0 });
    const ackFrame = encodeAgentAudioFrame(
      { kind: AGENT_AUDIO_KIND, version: PROTOCOL_VERSION, turn_id: 1, seq: 0 },
      new Uint8Array(960),
    );
    ws.onmessage?.({ data: ackFrame.buffer.slice(0) } as MessageEvent<unknown>);

    // Reply audio starts at seq 1 -> anchors t1_client = now + 25 ms.
    vi.advanceTimersByTime(200);
    sendServerJson(ws, { type: "audio_start", turn_id: 1, kind: "reply", seq: 1 });
    const replyFrame = encodeAgentAudioFrame(
      { kind: AGENT_AUDIO_KIND, version: PROTOCOL_VERSION, turn_id: 1, seq: 1 },
      new Uint8Array(960),
    );
    ws.onmessage?.({ data: replyFrame.buffer.slice(0) } as MessageEvent<unknown>);

    sendServerJson(ws, {
      type: "turn_metrics",
      turn_id: 1,
      t0_seq: 1,
      vad_end_ms: 576,
      stt_final_ms: 80,
      llm_first_token_ms: 150,
      first_sentence_ms: 20,
      tool_ms: null,
      ack_audio_ms: 100,
      tts_first_audio_ms: 90,
      total_ms: 300,
      total_client_ms: null,
      client_latency_source: null,
      detect_to_stop_ms: null,
      llm_provider: "fake-qwen",
      outcome: "ok",
      interrupted: false,
    });

    // t0_client (sentSeq=1) was at +20ms, reply frame scheduled at +320ms (+25ms outputLatency) => 325ms.
    expect(ctrl.getSnapshot().turnLatencies).toEqual([
      {
        turnId: 1,
        t0Seq: 1,
        totalServerMs: 300,
        totalClientMs: 325,
        clientLatencySource: "outputLatency",
        outcome: "ok",
      },
    ]);

    const sentJson = ws.sent
      .filter((item): item is string => typeof item === "string")
      .map((item) => JSON.parse(item) as Record<string, unknown>);
    expect(sentJson).toContainEqual({
      type: "client_turn_metrics",
      turn_id: 1,
      total_client_ms: 325,
      client_latency_source: "outputLatency",
    });

    ctrl.unmount();
  });

  it("loads session transcript and metrics via GET /sessions/:id (Q6)", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    const ws = harness.sockets[0]!;
    readySocket(ws);
    sendServerJson(ws, { type: "call_ended", reason: "user_end_call" });

    harness.fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        session: {
          id: "11111111-1111-4111-8111-111111111111",
          started_at: 1000,
          ended_at: 5000,
          end_reason: "user_end_call",
          timezone: "UTC",
          config: {},
        },
        transcript: [
          {
            turn_id: 1,
            role: "user",
            kind: "reply",
            text: "Hello.",
            spoken_text: null,
            played_ms: null,
            interrupted: false,
            heard_estimated: false,
            tool_calls: [],
            created_at: 2000,
          },
          {
            turn_id: 1,
            role: "agent",
            kind: "reply",
            text: "Okay.",
            spoken_text: "Okay.",
            played_ms: 160,
            interrupted: false,
            heard_estimated: false,
            tool_calls: [],
            created_at: 2500,
          },
        ],
        metrics: [
          {
            turn_id: 1,
            t0_seq: 10,
            vad_end_ms: 576,
            stt_final_ms: 80,
            llm_first_token_ms: 20,
            first_sentence_ms: 5,
            tool_ms: null,
            ack_audio_ms: null,
            tts_first_audio_ms: 20,
            total_ms: 130,
            total_client_ms: null,
            client_latency_source: null,
            detect_to_stop_ms: null,
            llm_provider: "fake-qwen",
            outcome: "ok",
          },
        ],
        errors: [],
      }),
    });

    await ctrl.loadTranscript();
    expect(harness.fetchMock).toHaveBeenNthCalledWith(
      2,
      "/sessions/11111111-1111-4111-8111-111111111111",
    );
    expect(harness.fetchMock).toHaveBeenLastCalledWith(
      "/sessions/11111111-1111-4111-8111-111111111111/cost",
      WITH_SIGNAL,
    );
    expect(ctrl.getSnapshot().transcriptStatus).toBe("loaded");
    expect(ctrl.getSnapshot().transcriptData?.transcript).toHaveLength(2);
    expect(ctrl.getSnapshot().transcriptData?.metrics).toHaveLength(1);

    ctrl.unmount();
  });

  it("executes local barge-in stop, waits for worklet playedSamples, drops stale frames, and ramps gain back on next turn (I6/I7/Q3)", async () => {
    const harness = setupMocks();
    let vadOpts: CreateMicVadDetectorOptions | null = null;
    const vadStart = vi.fn(async () => {});
    const vadDestroy = vi.fn(async () => {});

    const ctrl = new VoiceCallController({
      createVadDetector: async (opts) => {
        vadOpts = opts;
        return { start: vadStart, destroy: vadDestroy };
      },
    });
    await ctrl.startCall();
    expect(vadStart).toHaveBeenCalledTimes(1);

    const ws = harness.sockets[0]!;
    readySocket(ws);
    const playbackCtx = harness.audioContexts[1]!;
    const playbackGain = playbackCtx.gains[0]!;
    const playbackNode = harness.workletNodes.find(
      (n) => n.name === "playback-processor",
    )!;

    // Announce reply turn 1 and push frame 0.
    sendServerJson(ws, {
      type: "audio_start",
      turn_id: 1,
      seq: 0,
      kind: "reply",
    });
    ws.onmessage?.({
      data: encodeAgentAudioFrame(
        {
          kind: AGENT_AUDIO_KIND,
          version: PROTOCOL_VERSION,
          turn_id: 1,
          seq: 0,
        },
        new Uint8Array(960),
      ).buffer.slice(0),
    } as MessageEvent<unknown>);

    // Trigger vad-web speech start then speech real start.
    vadOpts!.onSpeechStart();
    expect(ctrl.getSnapshot().telemetry.clientVadTriggersDuringPlayback).toBe(1);

    const sentCountBeforeInterrupt = ws.sent.length;
    vadOpts!.onSpeechRealStart();

    // Local stop occurred immediately (5 ms linear ramp + worklet interrupt), before WS interrupt is sent.
    expect(playbackGain.gain.cancelScheduledValues).toHaveBeenCalledWith(1.5);
    expect(playbackGain.gain.setValueAtTime).toHaveBeenCalledWith(1, 1.5);
    expect(playbackGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(
      0,
      1.505,
    );
    expect(playbackNode.port.postMessage).toHaveBeenCalledWith({
      type: "interrupt",
      turnId: 1,
    });
    expect(ws.sent.length).toBe(sentCountBeforeInterrupt);

    // Late Turn 1 frame arriving while waiting for worklet reply is dropped at streamGate.
    const pushCountBeforeStale = playbackNode.port.postMessage.mock.calls.filter(
      (call) => (call[0] as { type?: string }).type === "push",
    ).length;
    ws.onmessage?.({
      data: encodeAgentAudioFrame(
        {
          kind: AGENT_AUDIO_KIND,
          version: PROTOCOL_VERSION,
          turn_id: 1,
          seq: 1,
        },
        new Uint8Array(960),
      ).buffer.slice(0),
    } as MessageEvent<unknown>);
    const pushCountAfterStale = playbackNode.port.postMessage.mock.calls.filter(
      (call) => (call[0] as { type?: string }).type === "push",
    ).length;
    expect(pushCountAfterStale).toBe(pushCountBeforeStale);

    // Worklet acknowledges with exact playedSamples -> WS interrupt sent immediately.
    playbackNode.port.onmessage?.({
      data: { type: "interrupted", turnId: 1, playedSamples: 2400 },
    } as MessageEvent<unknown>);

    const interruptSent = ws.sent
      .slice(sentCountBeforeInterrupt)
      .filter((item): item is string => typeof item === "string")
      .map((item) => JSON.parse(item) as Record<string, unknown>);
    expect(interruptSent).toHaveLength(1);
    expect(interruptSent[0]?.type).toBe("interrupt");
    expect(interruptSent[0]?.turn_id).toBe(1);
    expect(interruptSent[0]?.played_ms).toBe(100);
    expect(typeof interruptSent[0]?.detect_to_stop_ms).toBe("number");
    expect(ctrl.getSnapshot().telemetry.bargeInCount).toBe(1);
    expect(ctrl.getSnapshot().telemetry.lastDetectToStopMs).not.toBeNull();

    // Advance past 20 ms fallback to make sure no duplicate interrupt is sent.
    vi.advanceTimersByTime(30);
    expect(ws.sent.length).toBe(sentCountBeforeInterrupt + 1);

    // Next turn audio_start restores playbackGain via a 5 ms linear ramp (I7).
    playbackCtx.currentTime = 2.0;
    sendServerJson(ws, {
      type: "audio_start",
      turn_id: 2,
      seq: 0,
      kind: "reply",
    });
    expect(playbackGain.gain.cancelScheduledValues).toHaveBeenCalledWith(2.0);
    expect(playbackGain.gain.setValueAtTime).toHaveBeenCalledWith(0, 2.0);
    expect(playbackGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(
      1,
      2.005,
    );

    ctrl.unmount();
    expect(vadDestroy).toHaveBeenCalledTimes(1);
  });

  it("falls back to cached playedSamples after 20 ms if worklet does not emit interrupted (Q3)", async () => {
    const harness = setupMocks();
    let vadOpts: CreateMicVadDetectorOptions | null = null;

    const ctrl = new VoiceCallController({
      createVadDetector: async (opts) => {
        vadOpts = opts;
        return { start: async () => {}, destroy: async () => {} };
      },
    });
    await ctrl.startCall();
    const ws = harness.sockets[0]!;
    readySocket(ws);
    const playbackNode = harness.workletNodes.find(
      (n) => n.name === "playback-processor",
    )!;

    sendServerJson(ws, {
      type: "audio_start",
      turn_id: 1,
      seq: 0,
      kind: "ack",
    });
    playbackNode.port.onmessage?.({
      data: {
        type: "stats",
        turnId: 1,
        bufferedSamples: 480,
        playedSamples: 1200,
        underruns: 0,
        overflows: 0,
        windowRmsDb: -18,
        maxWindowRmsDb: -18,
      },
    } as MessageEvent<unknown>);

    const beforeCount = ws.sent.length;
    vadOpts!.onSpeechRealStart();
    expect(ws.sent.length).toBe(beforeCount);

    vi.advanceTimersByTime(20);
    expect(ws.sent.length).toBe(beforeCount + 1);
    const sent = JSON.parse(ws.sent[beforeCount] as string) as Record<
      string,
      unknown
    >;
    expect(sent.type).toBe("interrupt");
    expect(sent.turn_id).toBe(1);
    expect(sent.played_ms).toBe(50);

    ctrl.unmount();
  });

  it("does not arm barge-in for clip audio (fallback/goodbye) or after playback_done (I6)", async () => {
    const harness = setupMocks();
    let vadOpts: CreateMicVadDetectorOptions | null = null;

    const ctrl = new VoiceCallController({
      createVadDetector: async (opts) => {
        vadOpts = opts;
        return { start: async () => {}, destroy: async () => {} };
      },
    });
    await ctrl.startCall();
    const ws = harness.sockets[0]!;
    readySocket(ws);
    const playbackCtx = harness.audioContexts[1]!;
    const playbackGain = playbackCtx.gains[0]!;
    const playbackNode = harness.workletNodes.find(
      (n) => n.name === "playback-processor",
    )!;

    // 1. Triggering while no turn is active does nothing.
    vadOpts!.onSpeechStart();
    vadOpts!.onVADMisfire();
    vadOpts!.onSpeechRealStart();
    expect(ctrl.getSnapshot().telemetry.clientVadTriggersDuringPlayback).toBe(0);
    expect(ctrl.getSnapshot().telemetry.clientVadMisfiresDuringPlayback).toBe(0);
    expect(ctrl.getSnapshot().telemetry.bargeInCount).toBe(0);

    // 2. Fallback/goodbye clip (kind: "clip") does NOT arm barge-in.
    sendServerJson(ws, {
      type: "audio_start",
      turn_id: 1,
      seq: 0,
      kind: "clip",
    });
    ws.onmessage?.({
      data: encodeAgentAudioFrame(
        {
          kind: AGENT_AUDIO_KIND,
          version: PROTOCOL_VERSION,
          turn_id: 1,
          seq: 0,
        },
        new Uint8Array(960),
      ).buffer.slice(0),
    } as MessageEvent<unknown>);

    const sentBeforeClipVad = ws.sent.length;
    vadOpts!.onSpeechStart();
    vadOpts!.onVADMisfire();
    vadOpts!.onSpeechRealStart();
    vi.advanceTimersByTime(30);

    expect(playbackGain.gain.linearRampToValueAtTime).not.toHaveBeenCalled();
    expect(playbackNode.port.postMessage).not.toHaveBeenCalledWith({
      type: "interrupt",
      turnId: 1,
    });
    expect(ws.sent.length).toBe(sentBeforeClipVad);
    expect(ctrl.getSnapshot().telemetry.bargeInCount).toBe(0);

    // 3. After reply turn 2 completes playback_done, barge-in disarms.
    sendServerJson(ws, {
      type: "audio_start",
      turn_id: 2,
      seq: 0,
      kind: "reply",
    });
    vadOpts!.onVADMisfire();
    expect(ctrl.getSnapshot().telemetry.clientVadMisfiresDuringPlayback).toBe(1);

    sendServerJson(ws, {
      type: "agent_audio_end",
      turn_id: 2,
      total_bytes: 0,
    });
    const sentAfterDone = ws.sent.length;
    vadOpts!.onSpeechRealStart();
    vi.advanceTimersByTime(30);
    expect(ws.sent.length).toBe(sentAfterDone);
    expect(ctrl.getSnapshot().telemetry.bargeInCount).toBe(0);

    ctrl.unmount();
  });

  it("skips creating vadDetector in echo mode", async () => {
    setupMocks();
    const createVad = vi.fn(async () => ({
      start: async () => {},
      destroy: async () => {},
    }));
    const ctrl = new VoiceCallController({
      mode: "echo",
      createVadDetector: createVad,
    });
    await ctrl.startCall();
    expect(createVad).not.toHaveBeenCalled();
    ctrl.unmount();
  });

  it("marks interrupted agent captions when turn_metrics reports interrupted: true", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    const ws = harness.sockets[0]!;
    readySocket(ws);

    sendServerJson(ws, {
      type: "transcript_final",
      turn_id: 1,
      text: "Check my order",
    });
    sendServerJson(ws, {
      type: "agent_text",
      turn_id: 1,
      sentence_idx: 0,
      text: "Your order has shipped.",
    });

    expect(ctrl.getSnapshot().captions[1]).toMatchObject({
      kind: "agent",
      turnId: 1,
      text: "Your order has shipped.",
      interrupted: false,
    });

    sendServerJson(ws, {
      type: "turn_metrics",
      turn_id: 1,
      t0_seq: 10,
      vad_end_ms: 576,
      stt_final_ms: 80,
      llm_first_token_ms: 150,
      first_sentence_ms: 20,
      tool_ms: null,
      ack_audio_ms: null,
      tts_first_audio_ms: 90,
      total_ms: 300,
      total_client_ms: null,
      client_latency_source: null,
      detect_to_stop_ms: 2.1,
      llm_provider: "fake-qwen",
      outcome: "interrupted",
      interrupted: true,
    });

    expect(ctrl.getSnapshot().captions[1]).toMatchObject({
      kind: "agent",
      turnId: 1,
      text: "Your order has shipped.",
      interrupted: true,
    });

    ctrl.unmount();
  });

  it("sets error banner state and makes no POST /sessions call in agent mode (echoMode: false) when getUserMedia rejects", async () => {
    const harness = setupMocks();
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi
          .fn()
          .mockRejectedValue(new DOMException("Permission denied", "NotAllowedError")),
      },
    });
    const ctrl = new VoiceCallController({ echoMode: false });
    await ctrl.startCall();

    const snap = ctrl.getSnapshot();
    expect(snap.echoMode).toBe(false);
    expect(snap.mode).toBe("agent");
    expect(snap.connectionStatus).toBe("idle");
    expect(snap.errorMessage).toMatch(/Microphone permission was denied/i);
    expect(snap.errorRecoverable).toBe(false);
    expect(harness.fetchMock).not.toHaveBeenCalled();

    ctrl.unmount();
  });
});

describe("VoiceCallController (end reason after a user end)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("sets endReason user_end_call when the socket closes after end_call with no call_ended", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    const ws = harness.sockets[0]!;
    readySocket(ws);

    ctrl.endCall();
    expect(ws.sent).toContain(JSON.stringify({ type: "end_call" }));

    vi.advanceTimersByTime(299);
    expect(ws.close).toHaveBeenCalledTimes(0);
    expect(ctrl.getSnapshot().endReason).toBeNull();

    vi.advanceTimersByTime(1);
    expect(ws.close).toHaveBeenCalledWith(1000, "user_end_call");
    const snap = ctrl.getSnapshot();
    expect(snap.endReason).toBe("user_end_call");
    expect(snap.connectionStatus).toBe("disconnected");
    expect(snap.serverState).toBe("ENDED");
    expect(snap.errorMessage).toBeNull();

    ctrl.unmount();
  });

  it("sets endReason user_end_call when the socket closes before the 300 ms timer after end_call", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    const ws = harness.sockets[0]!;
    readySocket(ws);

    ctrl.endCall();
    vi.advanceTimersByTime(100);
    ws.readyState = 3;
    ws.onclose?.({ code: 1006, reason: "" } as CloseEvent);

    const snap = ctrl.getSnapshot();
    expect(snap.endReason).toBe("user_end_call");
    expect(snap.connectionStatus).toBe("disconnected");
    expect(snap.serverState).toBe("ENDED");

    vi.advanceTimersByTime(300);
    expect(ws.close).toHaveBeenCalledTimes(0);

    ctrl.unmount();
  });

  it("keeps the reason of a call_ended that arrives after end_call and before the close", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    const ws = harness.sockets[0]!;
    readySocket(ws);

    ctrl.endCall();
    sendServerJson(ws, { type: "call_ended", reason: "max_duration" });
    expect(ctrl.getSnapshot().endReason).toBe("max_duration");

    vi.advanceTimersByTime(300);
    expect(ws.close).toHaveBeenCalledWith(1000, "user_end_call");
    const snap = ctrl.getSnapshot();
    expect(snap.endReason).toBe("max_duration");
    expect(snap.connectionStatus).toBe("disconnected");
    expect(snap.serverState).toBe("ENDED");

    ctrl.unmount();
  });

  it("leaves endReason null and sets disconnected when the socket drops in the middle of a call", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    const ws = harness.sockets[0]!;
    readySocket(ws);

    ws.readyState = 3;
    ws.onclose?.({ code: 1006, reason: "" } as CloseEvent);

    const snap = ctrl.getSnapshot();
    expect(snap.connectionStatus).toBe("disconnected");
    expect(snap.serverState).toBe("ENDED");
    expect(snap.endReason).toBeNull();
    expect(snap.errorMessage).toBeNull();

    ctrl.endCall();
    vi.advanceTimersByTime(300);
    expect(ctrl.getSnapshot().endReason).toBeNull();
    expect(ws.close).toHaveBeenCalledTimes(0);

    ctrl.unmount();
  });

  it("ignores a call_ended that arrives after the local close and throws no error", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    const ws = harness.sockets[0]!;
    readySocket(ws);

    ctrl.endCall();
    vi.advanceTimersByTime(300);
    expect(ctrl.getSnapshot().endReason).toBe("user_end_call");

    const before = ctrl.getSnapshot();
    const listener = vi.fn();
    ctrl.subscribe(listener);

    expect(() =>
      sendServerJson(ws, { type: "call_ended", reason: "internal_error" }),
    ).not.toThrow();

    expect(ctrl.getSnapshot()).toBe(before);
    expect(listener).toHaveBeenCalledTimes(0);
    expect(ctrl.getSnapshot().endReason).toBe("user_end_call");
    expect(ctrl.getSnapshot().errorMessage).toBeNull();

    ctrl.unmount();
  });
});

describe("VoiceCallController (session token)", () => {
  const SESSION_ID = "11111111-1111-4111-8111-111111111111";
  // A token with characters that a URL query must encode.
  const TOKEN = "v1.1767225600000.Ab+c/d=e&f?g#h";
  const ENCODED_TOKEN = "v1.1767225600000.Ab%2Bc%2Fd%3De%26f%3Fg%23h";
  const INVALID_RESPONSE_MESSAGE = "POST /sessions returned an invalid session_id";

  function mockCreateSession(
    harness: ControllerTestHarness,
    body: unknown,
  ): void {
    harness.fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => body,
    });
  }

  function mockTranscript(
    harness: ControllerTestHarness,
    status: number,
    body: unknown,
  ): void {
    harness.fetchMock.mockResolvedValueOnce({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });
  }

  const TRANSCRIPT_BODY = {
    session: {
      id: SESSION_ID,
      started_at: 1000,
      ended_at: 5000,
      end_reason: "user_end_call",
      timezone: "UTC",
      config: {},
    },
    transcript: [],
    metrics: [],
    errors: [],
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("adds the token of POST /sessions to the WebSocket URL with each value encoded", async () => {
    const harness = setupMocks();
    mockCreateSession(harness, {
      session_id: SESSION_ID,
      token: TOKEN,
      token_expires_at: 1767225600000,
    });
    const ctrl = new VoiceCallController();
    await ctrl.startCall();

    expect(harness.sockets).toHaveLength(1);
    const wsUrl = new URL(harness.sockets[0]!.url);
    expect(wsUrl.pathname).toBe("/ws/voice");
    expect(wsUrl.search).toBe(
      `?session_id=${SESSION_ID}&token=${ENCODED_TOKEN}`,
    );
    expect(wsUrl.searchParams.get("token")).toBe(TOKEN);
    expect(ctrl.getSnapshot().sessionId).toBe(SESSION_ID);
    expect(ctrl.getSnapshot().errorMessage).toBeNull();

    ctrl.unmount();
  });

  it("keeps the WebSocket URL and GET /sessions/<id> of today when the response has no token", async () => {
    const harness = setupMocks();
    mockCreateSession(harness, { session_id: SESSION_ID });
    const ctrl = new VoiceCallController();
    await ctrl.startCall();

    const wsUrl = new URL(harness.sockets[0]!.url);
    expect(wsUrl.pathname).toBe("/ws/voice");
    expect(wsUrl.search).toBe(`?session_id=${SESSION_ID}`);
    expect(harness.sockets[0]!.url).not.toContain("token");

    readySocket(harness.sockets[0]!);
    sendServerJson(harness.sockets[0]!, {
      type: "call_ended",
      reason: "user_end_call",
    });
    mockTranscript(harness, 200, TRANSCRIPT_BODY);
    await ctrl.loadTranscript();

    const sessionCall = harness.fetchMock.mock.calls.at(-2)!;
    expect(sessionCall).toEqual([`/sessions/${SESSION_ID}`]);
    expect(harness.fetchMock.mock.calls.at(-1)).toEqual([
      `/sessions/${SESSION_ID}/cost`,
      WITH_SIGNAL,
    ]);
    expect(ctrl.getSnapshot().transcriptStatus).toBe("loaded");

    ctrl.unmount();
  });

  it.each([
    ["an empty session_id (the case of today)", { session_id: "" }],
    ["an empty token", { session_id: SESSION_ID, token: "" }],
    ["a token that is a number", { session_id: SESSION_ID, token: 123 }],
    ["a token that is null", { session_id: SESSION_ID, token: null }],
    [
      "a token of 513 characters",
      { session_id: SESSION_ID, token: "a".repeat(513) },
    ],
    [
      "a token_expires_at that is not an integer",
      { session_id: SESSION_ID, token: TOKEN, token_expires_at: "soon" },
    ],
  ])(
    "does not start the call and shows the error of an invalid session_id for %s",
    async (_name, body) => {
      const harness = setupMocks();
      mockCreateSession(harness, body);
      const ctrl = new VoiceCallController();
      await ctrl.startCall();

      expect(harness.sockets).toHaveLength(0);
      const snap = ctrl.getSnapshot();
      expect(snap.connectionStatus).toBe("disconnected");
      expect(snap.errorMessage).toBe(INVALID_RESPONSE_MESSAGE);
      expect(snap.errorRecoverable).toBe(false);
      expect(snap.sessionId).toBeNull();
      expect(harness.fetchMock).toHaveBeenCalledTimes(1);

      ctrl.unmount();
    },
  );

  it("adds the token to GET /sessions/<id> and loads the transcript", async () => {
    const harness = setupMocks();
    mockCreateSession(harness, {
      session_id: SESSION_ID,
      token: TOKEN,
      token_expires_at: 1767225600000,
    });
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    readySocket(harness.sockets[0]!);
    sendServerJson(harness.sockets[0]!, {
      type: "call_ended",
      reason: "user_end_call",
    });

    mockTranscript(harness, 200, TRANSCRIPT_BODY);
    await ctrl.loadTranscript();

    const sessionCall = harness.fetchMock.mock.calls.at(-2)!;
    expect(sessionCall).toEqual([`/sessions/${SESSION_ID}?token=${ENCODED_TOKEN}`]);
    expect(harness.fetchMock.mock.calls.at(-1)).toEqual([
      `/sessions/${SESSION_ID}/cost?token=${ENCODED_TOKEN}`,
      WITH_SIGNAL,
    ]);
    expect(ctrl.getSnapshot().transcriptStatus).toBe("loaded");
    expect(ctrl.getSnapshot().transcriptError).toBeNull();

    ctrl.unmount();
  });

  it("shows the transcript error of today when GET /sessions/<id> with the token gets 401", async () => {
    const harness = setupMocks();
    mockCreateSession(harness, { session_id: SESSION_ID, token: TOKEN });
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    readySocket(harness.sockets[0]!);

    mockTranscript(harness, 401, {
      error: "invalid_session_token",
      message: "The session token is not valid.",
    });
    await ctrl.loadTranscript();

    expect(harness.fetchMock.mock.calls.at(-1)).toEqual([
      `/sessions/${SESSION_ID}?token=${ENCODED_TOKEN}`,
    ]);
    const snap = ctrl.getSnapshot();
    expect(snap.transcriptStatus).toBe("error");
    expect(snap.transcriptError).toBe("Failed to load transcript (HTTP 401).");
    expect(snap.transcriptData).toBeNull();

    ctrl.unmount();
  });

  it("sends no token of an earlier call when the next POST /sessions has no token", async () => {
    const harness = setupMocks();
    mockCreateSession(harness, { session_id: SESSION_ID, token: TOKEN });
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    readySocket(harness.sockets[0]!);
    ctrl.endCall();
    vi.advanceTimersByTime(300);

    const secondId = "22222222-2222-4222-8222-222222222222";
    mockCreateSession(harness, { session_id: secondId });
    await ctrl.startCall();

    expect(harness.sockets).toHaveLength(2);
    expect(new URL(harness.sockets[1]!.url).search).toBe(
      `?session_id=${secondId}`,
    );
    readySocket(harness.sockets[1]!);
    mockTranscript(harness, 200, {
      ...TRANSCRIPT_BODY,
      session: { ...TRANSCRIPT_BODY.session, id: secondId },
    });
    await ctrl.loadTranscript();
    expect(harness.fetchMock.mock.calls.at(-2)).toEqual([
      `/sessions/${secondId}`,
    ]);
    expect(harness.fetchMock.mock.calls.at(-1)).toEqual([
      `/sessions/${secondId}/cost`,
      WITH_SIGNAL,
    ]);

    ctrl.unmount();
  });

  it("keeps the token out of storage, cookies, the console, the page URL and the snapshot", async () => {
    const harness = setupMocks();
    const consoleSpies = (
      ["log", "info", "warn", "error", "debug", "trace"] as const
    ).map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    const pushStateSpy = vi.spyOn(window.history, "pushState");
    const replaceStateSpy = vi.spyOn(window.history, "replaceState");
    const pageUrlBefore = window.location.href;

    mockCreateSession(harness, {
      session_id: SESSION_ID,
      token: TOKEN,
      token_expires_at: 1767225600000,
    });
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    const ws = harness.sockets[0]!;
    readySocket(ws);
    ws.onerror?.(new Event("error"));
    sendServerJson(ws, { type: "call_ended", reason: "user_end_call" });

    mockTranscript(harness, 401, { error: "invalid_session_token" });
    await ctrl.loadTranscript();
    mockTranscript(harness, 200, TRANSCRIPT_BODY);
    await ctrl.loadTranscript();
    harness.fetchMock.mockRejectedValueOnce(new Error("network down"));
    await ctrl.loadTranscript();

    const leaks = (value: unknown): boolean =>
      JSON.stringify(value ?? null).includes("Ab+c") ||
      JSON.stringify(value ?? null).includes("Ab%2Bc");
    for (const spy of consoleSpies) {
      expect(spy.mock.calls.some((args) => leaks(args))).toBe(false);
    }
    expect(setItemSpy.mock.calls.some((args) => leaks(args))).toBe(false);
    expect(leaks({ ...localStorage })).toBe(false);
    expect(leaks({ ...sessionStorage })).toBe(false);
    expect(leaks(document.cookie)).toBe(false);
    expect(pushStateSpy).not.toHaveBeenCalled();
    expect(replaceStateSpy).not.toHaveBeenCalled();
    expect(window.location.href).toBe(pageUrlBefore);
    expect(leaks(ctrl.getSnapshot())).toBe(false);
    // Control: the token is in the WebSocket URL, so the check can find it.
    expect(leaks(ws.url)).toBe(true);

    ctrl.unmount();
  });
});

describe("VoiceCallController (turn metrics for the waterfall)", () => {
  // A full turn_metrics payload: each key of TurnMetricsEventSchema.
  function turnMetricsPayload(
    turnId: number,
    totalMs: number | null,
  ): Record<string, unknown> {
    return {
      type: "turn_metrics",
      turn_id: turnId,
      t0_seq: turnId * 5,
      vad_end_ms: 576,
      stt_final_ms: 82,
      llm_first_token_ms: 140,
      first_sentence_ms: 12,
      tool_ms: null,
      first_sentence_start_ms: null,
      tool_start_ms: null,
      ack_audio_ms: null,
      tts_first_audio_ms: 95,
      total_ms: totalMs,
      total_client_ms: null,
      client_latency_source: null,
      detect_to_stop_ms: null,
      llm_provider: "fake-qwen",
      outcome: "ok",
      interrupted: false,
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps each turn_metrics event in arrival sequence", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    const ws = harness.sockets[0]!;
    readySocket(ws);

    const turn1 = turnMetricsPayload(1, 900);
    const turn2 = {
      ...turnMetricsPayload(2, 1400),
      tool_ms: 310,
      ack_audio_ms: 60,
      llm_provider: null,
      outcome: "interrupted",
      interrupted: true,
      detect_to_stop_ms: 45,
    };
    sendServerJson(ws, turn1);
    sendServerJson(ws, turn2);

    expect(ctrl.getSnapshot().turnMetrics).toEqual([turn1, turn2]);
    expect(Object.keys(ctrl.getSnapshot().turnMetrics[1]!)).toHaveLength(19);

    ctrl.unmount();
  });

  it("replaces the event of a turn that sends turn_metrics again", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    const ws = harness.sockets[0]!;
    readySocket(ws);

    const turn1 = turnMetricsPayload(1, 900);
    const turn2 = turnMetricsPayload(2, 1100);
    const turn1Again = turnMetricsPayload(1, 950);
    sendServerJson(ws, turn1);
    sendServerJson(ws, turn2);
    sendServerJson(ws, turn1Again);

    const list = ctrl.getSnapshot().turnMetrics;
    expect(list).toHaveLength(2);
    expect(list[0]).toEqual(turn1Again);
    expect(list[1]).toEqual(turn2);

    ctrl.unmount();
  });

  it("keeps the event as the server sent it", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();

    const ws = harness.sockets[0]!;
    const captureNode = harness.workletNodes.find(
      (n) => n.name === "capture-processor",
    )!;
    harness.audioContexts[1]!.outputLatency = 0.025; // 25 ms

    // The mic frames and the reply audio of the Q7 test.
    captureNode.port.onmessage?.({
      data: { type: "frame", seq: 0, pcm16Le: new Uint8Array(MIC_FRAME_BYTES) },
    } as MessageEvent<unknown>);
    readySocket(ws);
    vi.setSystemTime(1000);
    captureNode.port.onmessage?.({
      data: { type: "frame", seq: 1, pcm16Le: new Uint8Array(MIC_FRAME_BYTES) },
    } as MessageEvent<unknown>);
    vi.advanceTimersByTime(20);
    captureNode.port.onmessage?.({
      data: { type: "frame", seq: 2, pcm16Le: new Uint8Array(MIC_FRAME_BYTES) },
    } as MessageEvent<unknown>);
    vi.advanceTimersByTime(100);
    sendServerJson(ws, { type: "audio_start", turn_id: 1, kind: "ack", seq: 0 });
    const ackFrame = encodeAgentAudioFrame(
      { kind: AGENT_AUDIO_KIND, version: PROTOCOL_VERSION, turn_id: 1, seq: 0 },
      new Uint8Array(960),
    );
    ws.onmessage?.({ data: ackFrame.buffer.slice(0) } as MessageEvent<unknown>);
    vi.advanceTimersByTime(200);
    sendServerJson(ws, { type: "audio_start", turn_id: 1, kind: "reply", seq: 1 });
    const replyFrame = encodeAgentAudioFrame(
      { kind: AGENT_AUDIO_KIND, version: PROTOCOL_VERSION, turn_id: 1, seq: 1 },
      new Uint8Array(960),
    );
    ws.onmessage?.({ data: replyFrame.buffer.slice(0) } as MessageEvent<unknown>);

    const sent = { ...turnMetricsPayload(1, 300), t0_seq: 1, ack_audio_ms: 100 };
    sendServerJson(ws, sent);

    const snapshot = ctrl.getSnapshot();
    expect(typeof snapshot.turnLatencies[0]!.totalClientMs).toBe("number");
    expect(snapshot.turnMetrics[0]!.total_client_ms).toBeNull();
    expect(snapshot.turnMetrics[0]!.client_latency_source).toBeNull();
    expect(snapshot.turnMetrics[0]).toEqual(sent);

    ctrl.unmount();
  });

  it("clears the turn metrics when a new call starts", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    expect(ctrl.getSnapshot().turnMetrics).toEqual([]);

    await ctrl.startCall();
    readySocket(harness.sockets[0]!);
    sendServerJson(harness.sockets[0]!, turnMetricsPayload(1, 900));
    expect(ctrl.getSnapshot().turnMetrics).toHaveLength(1);

    ctrl.endCall();
    vi.advanceTimersByTime(300);
    await ctrl.startCall();

    expect(harness.sockets).toHaveLength(2);
    expect(ctrl.getSnapshot().turnMetrics).toEqual([]);

    ctrl.unmount();
  });

  it("ignores a turn_metrics event that fails the schema", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    const ws = harness.sockets[0]!;
    readySocket(ws);

    sendServerJson(ws, { ...turnMetricsPayload(1, 900), vad_end_ms: -1 });

    expect(ctrl.getSnapshot().turnMetrics).toEqual([]);
    expect(ctrl.getSnapshot().turnLatencies).toEqual([]);

    ctrl.unmount();
  });
});

describe("VoiceCallController (the key summary of GET /sessions/<id>)", () => {
  const SESSION_ID = "11111111-1111-4111-8111-111111111111";

  const BODY_WITH_NO_SUMMARY = {
    session: {
      id: SESSION_ID,
      started_at: 1000,
      ended_at: 5000,
      end_reason: "user_end_call",
      timezone: "UTC",
      config: {},
    },
    transcript: [],
    metrics: [],
    errors: [],
  };

  const OK_SUMMARY = {
    status: "ok",
    intent: "Check two orders",
    orders: [
      { order_id: "1042", status: "shipped" },
      { order_id: "2077", status: null },
    ],
    result: "The agent gave the status of order 1042.",
    follow_up: null,
    model: "openai/gpt-oss-20b",
    prompt_version: "summary-v1",
    reason: null,
    created_at: 6000,
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const COST_CALL = [`/sessions/${SESSION_ID}/cost`, WITH_SIGNAL];

  async function loadWithBody(body: unknown) {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    readySocket(harness.sockets[0]!);
    sendServerJson(harness.sockets[0]!, {
      type: "call_ended",
      reason: "user_end_call",
    });
    harness.fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => body,
    });
    await ctrl.loadTranscript();
    expect(harness.fetchMock).toHaveBeenNthCalledWith(2, `/sessions/${SESSION_ID}`);
    const snapshot = ctrl.getSnapshot();
    // Each call of fetch after POST /sessions and GET /sessions/<id>.
    const costCalls = harness.fetchMock.mock.calls.slice(2);
    ctrl.unmount();
    return { snap: snapshot, costCalls };
  }

  it("loads a response with an ok summary and keeps the summary in transcriptData", async () => {
    const { snap, costCalls } = await loadWithBody({ ...BODY_WITH_NO_SUMMARY, summary: OK_SUMMARY });
    expect(snap.transcriptStatus).toBe("loaded");
    expect(snap.transcriptError).toBeNull();
    expect(snap.transcriptData?.summary).toEqual(OK_SUMMARY);
    expect(costCalls).toEqual([COST_CALL]);
  });

  it("loads a response with summary null", async () => {
    const { snap, costCalls } = await loadWithBody({ ...BODY_WITH_NO_SUMMARY, summary: null });
    expect(snap.transcriptStatus).toBe("loaded");
    expect(snap.transcriptData?.summary).toBeNull();
    expect(costCalls).toEqual([COST_CALL]);
  });

  it("loads a response with no key summary, because the field is optional", async () => {
    const { snap, costCalls } = await loadWithBody(BODY_WITH_NO_SUMMARY);
    expect(snap.transcriptStatus).toBe("loaded");
    expect(snap.transcriptData).not.toBeNull();
    expect("summary" in (snap.transcriptData ?? {})).toBe(false);
    expect(costCalls).toEqual([COST_CALL]);
  });

  it("shows the error of today for a summary with a wrong status", async () => {
    const { snap, costCalls } = await loadWithBody({
      ...BODY_WITH_NO_SUMMARY,
      summary: { ...OK_SUMMARY, status: "done" },
    });
    expect(snap.transcriptStatus).toBe("error");
    expect(snap.transcriptError).toBe("Invalid session transcript response.");
    expect(snap.transcriptData).toBeNull();
    expect(costCalls).toEqual([]);
  });
});

describe("VoiceCallController (session data fetcher for the inspector)", () => {
  const SESSION_ID = "11111111-1111-4111-8111-111111111111";
  const TOKEN = "v1.1767225600000.Ab+c/d=e&f?g#h";
  const ENCODED_TOKEN = "v1.1767225600000.Ab%2Bc%2Fd%3De%26f%3Fg%23h";

  function mockCreateSession(harness: ControllerTestHarness, body: unknown): void {
    harness.fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => body,
    });
  }

  function mockDataResponse(harness: ControllerTestHarness): { status: number } {
    const response = { status: 200, ok: true, json: async () => ({}), blob: async () => new Blob() };
    harness.fetchMock.mockResolvedValueOnce(response);
    return response;
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("gives null before a call has a session ID", () => {
    setupMocks();
    const ctrl = new VoiceCallController();
    expect(ctrl.getSnapshot().sessionId).toBeNull();
    expect(ctrl.getSessionDataFetcher()).toBeNull();
    ctrl.unmount();
  });

  it("gives a fetcher that sends the token of POST /sessions with the signal", async () => {
    const harness = setupMocks();
    mockCreateSession(harness, {
      session_id: SESSION_ID,
      token: TOKEN,
      token_expires_at: 1767225600000,
    });
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    const fetcher = ctrl.getSessionDataFetcher();
    expect(fetcher).not.toBeNull();

    const response = mockDataResponse(harness);
    const signal = new AbortController().signal;
    const result = await fetcher!("/record", signal);

    expect(result).toBe(response);
    const lastCall = harness.fetchMock.mock.calls.at(-1)!;
    expect(lastCall).toHaveLength(2);
    expect(lastCall[0]).toBe(`/sessions/${SESSION_ID}/record?token=${ENCODED_TOKEN}`);
    expect(lastCall[1]).toEqual({ signal });
    expect((lastCall[1] as { signal: AbortSignal }).signal).toBe(signal);

    ctrl.unmount();
  });

  it("gives a fetcher with no query when POST /sessions gave no token", async () => {
    const harness = setupMocks();
    mockCreateSession(harness, { session_id: SESSION_ID });
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    const fetcher = ctrl.getSessionDataFetcher();
    expect(fetcher).not.toBeNull();

    mockDataResponse(harness);
    const signal = new AbortController().signal;
    await fetcher!("/record", signal);
    expect(harness.fetchMock.mock.calls.at(-1)).toEqual([`/sessions/${SESSION_ID}/record`, { signal }]);

    mockDataResponse(harness);
    await fetcher!("", signal);
    expect(harness.fetchMock.mock.calls.at(-1)).toEqual([`/sessions/${SESSION_ID}`, { signal }]);

    ctrl.unmount();
  });

  it("changes no state and keeps the token out of the snapshot", async () => {
    const harness = setupMocks();
    mockCreateSession(harness, {
      session_id: SESSION_ID,
      token: TOKEN,
      token_expires_at: 1767225600000,
    });
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    const listener = vi.fn();
    const unsubscribe = ctrl.subscribe(listener);
    const before = ctrl.getSnapshot();

    const fetcher = ctrl.getSessionDataFetcher();

    expect(fetcher).not.toBeNull();
    expect(ctrl.getSnapshot()).toBe(before);
    expect(listener).not.toHaveBeenCalled();
    const json = JSON.stringify(ctrl.getSnapshot());
    expect(json).not.toContain(TOKEN);
    expect(json).not.toContain(ENCODED_TOKEN);
    expect(Object.keys(fetcher!)).toEqual([]);

    unsubscribe();
    ctrl.unmount();
  });
});

describe("VoiceCallController (second request for a null summary)", () => {
  const SESSION_ID = "11111111-1111-4111-8111-111111111111";
  const NEW_SESSION_ID = "22222222-2222-4222-8222-222222222222";
  const SESSION_URL = `/sessions/${SESSION_ID}`;
  const NEW_SESSION_URL = `/sessions/${NEW_SESSION_ID}`;
  // The value of SUMMARY_REFETCH_DELAY_MS in controller.ts.
  const DELAY_MS = 3000;
  const TOKEN = "v1.1767225600000.Ab+c/d=e&f?g#h";
  const TOKEN_URL = `/sessions/${SESSION_ID}?token=v1.1767225600000.Ab%2Bc%2Fd%3De%26f%3Fg%23h`;
  const TOKEN_COST_URL = `/sessions/${SESSION_ID}/cost?token=v1.1767225600000.Ab%2Bc%2Fd%3De%26f%3Fg%23h`;

  function bodyFor(sessionId: string): Record<string, unknown> {
    return {
      session: {
        id: sessionId,
        started_at: 1000,
        ended_at: 5000,
        end_reason: "user_end_call",
        timezone: "UTC",
        config: {},
      },
      transcript: [],
      metrics: [],
      errors: [],
    };
  }

  const BODY_WITH_NO_SUMMARY = bodyFor(SESSION_ID);

  const OK_SUMMARY = {
    status: "ok",
    intent: "Check two orders",
    orders: [
      { order_id: "1042", status: "shipped" },
      { order_id: "2077", status: null },
    ],
    result: "The agent gave the status of order 1042.",
    follow_up: "Send the tracking link of order 2077.",
    model: "fake:summary",
    prompt_version: "summary-v1",
    reason: null,
    created_at: 6000,
  };

  const FAILED_SUMMARY = {
    status: "failed",
    intent: null,
    orders: null,
    result: null,
    follow_up: null,
    model: "fake:summary",
    prompt_version: "summary-v1",
    reason: "timeout",
    created_at: 6000,
  };

  const SKIPPED_SUMMARY = {
    ...FAILED_SUMMARY,
    status: "skipped",
    reason: "no_user_turn",
  };

  const NULL_BODY = { ...BODY_WITH_NO_SUMMARY, summary: null };
  const OK_BODY = { ...BODY_WITH_NO_SUMMARY, summary: OK_SUMMARY };

  interface MockResponse {
    ok: boolean;
    status: number;
    json: () => Promise<unknown>;
  }

  function response(status: number, body: unknown): MockResponse {
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    };
  }

  function mockGet(harness: ControllerTestHarness, status: number, body: unknown): void {
    harness.fetchMock.mockResolvedValueOnce(response(status, body));
  }

  function getCount(harness: ControllerTestHarness, url: string): number {
    return harness.fetchMock.mock.calls.filter((call) => call[0] === url).length;
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 5; i += 1) {
      await vi.advanceTimersByTimeAsync(0);
    }
  }

  /** Starts a call, ends it and closes its socket. The drift interval of an open call would replace the snapshot. */
  async function endedCall(
    harness: ControllerTestHarness,
    ctrl: VoiceCallController,
    sessionId: string = SESSION_ID,
  ): Promise<void> {
    await ctrl.startCall();
    const ws = harness.sockets.at(-1)!;
    ws.readyState = 1;
    ws.onopen?.(new Event("open"));
    sendServerJson(ws, {
      type: "session_ready",
      session_id: sessionId,
      protocol_version: PROTOCOL_VERSION,
      timezone: "UTC",
    });
    sendServerJson(ws, { type: "call_ended", reason: "user_end_call" });
    ws.close(1000, "");
    await settle();
  }

  async function manualLoad(
    harness: ControllerTestHarness,
    ctrl: VoiceCallController,
    status: number,
    body: unknown,
  ): Promise<void> {
    mockGet(harness, status, body);
    await ctrl.loadTranscript();
    await settle();
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("sends one automatic request after 3000 ms with the session URL as the only argument", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    await endedCall(harness, ctrl);
    await manualLoad(harness, ctrl, 200, NULL_BODY);
    expect(ctrl.getSnapshot().transcriptStatus).toBe("loaded");
    expect(getCount(harness, SESSION_URL)).toBe(1);

    mockGet(harness, 200, NULL_BODY);
    await vi.advanceTimersByTimeAsync(DELAY_MS - 1);
    expect(getCount(harness, SESSION_URL)).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(getCount(harness, SESSION_URL)).toBe(2);
    expect(harness.fetchMock).toHaveBeenNthCalledWith(4, SESSION_URL);
    expect(harness.fetchMock.mock.calls.at(-2)).toEqual([SESSION_URL]);
    expect(harness.fetchMock.mock.calls.at(-1)).toEqual([`${SESSION_URL}/cost`, WITH_SIGNAL]);

    ctrl.unmount();
  });

  it("sends a maximum of one automatic request in each call, also after more manual loads", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    await endedCall(harness, ctrl);
    await manualLoad(harness, ctrl, 200, NULL_BODY);

    mockGet(harness, 200, NULL_BODY);
    await vi.advanceTimersByTimeAsync(DELAY_MS);
    await settle();
    expect(getCount(harness, SESSION_URL)).toBe(2);
    await vi.advanceTimersByTimeAsync(60000);
    expect(getCount(harness, SESSION_URL)).toBe(2);

    await manualLoad(harness, ctrl, 200, NULL_BODY);
    await manualLoad(harness, ctrl, 200, NULL_BODY);
    expect(getCount(harness, SESSION_URL)).toBe(4);
    await vi.advanceTimersByTimeAsync(60000);
    await settle();
    expect(getCount(harness, SESSION_URL)).toBe(4);
    expect(ctrl.getSnapshot().transcriptData?.summary).toBeNull();

    ctrl.unmount();
  });

  it("applies a summary object of the automatic response in one update, with no loading state", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    await endedCall(harness, ctrl);
    await manualLoad(harness, ctrl, 200, NULL_BODY);

    let resolveLate: (value: MockResponse) => void = () => {};
    harness.fetchMock.mockReturnValueOnce(
      new Promise<MockResponse>((resolve) => {
        resolveLate = resolve;
      }),
    );
    const statuses: string[] = [];
    ctrl.subscribe(() => {
      statuses.push(ctrl.getSnapshot().transcriptStatus);
    });
    await vi.advanceTimersByTimeAsync(DELAY_MS);
    await settle();
    expect(getCount(harness, SESSION_URL)).toBe(2);
    expect(ctrl.getSnapshot().transcriptStatus).toBe("loaded");
    expect(ctrl.getSnapshot().transcriptError).toBeNull();
    expect(statuses).toEqual([]);

    resolveLate(response(200, OK_BODY));
    await settle();
    const snap = ctrl.getSnapshot();
    expect(snap.transcriptStatus).toBe("loaded");
    expect(snap.transcriptError).toBeNull();
    expect(snap.transcriptData).toEqual(OK_BODY);
    expect(snap.transcriptData?.summary).toEqual(OK_SUMMARY);
    expect(statuses).toEqual(["loaded"]);

    ctrl.unmount();
  });

  it.each<[string, () => Promise<MockResponse>]>([
    ["HTTP 500", async () => response(500, { error: "internal" })],
    ["a rejected fetch", () => Promise.reject(new Error("network down"))],
    [
      "a body that fails the schema",
      async () =>
        response(200, {
          ...BODY_WITH_NO_SUMMARY,
          summary: { ...OK_SUMMARY, status: "done" },
        }),
    ],
    ["a body with summary null", async () => response(200, NULL_BODY)],
  ])("keeps the snapshot and the console silent when the automatic request gets %s", async (_name, reply) => {
    const harness = setupMocks();
    const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );
    const ctrl = new VoiceCallController();
    await endedCall(harness, ctrl);
    await manualLoad(harness, ctrl, 200, NULL_BODY);

    const before = ctrl.getSnapshot();
    const listener = vi.fn();
    ctrl.subscribe(listener);
    for (const spy of consoleSpies) {
      spy.mockClear();
    }
    harness.fetchMock.mockImplementationOnce(reply);
    await vi.advanceTimersByTimeAsync(DELAY_MS);
    await settle();
    await vi.advanceTimersByTimeAsync(60000);

    expect(getCount(harness, SESSION_URL)).toBe(2);
    expect(Object.is(ctrl.getSnapshot(), before)).toBe(true);
    expect(listener).not.toHaveBeenCalled();
    for (const spy of consoleSpies) {
      expect(spy).not.toHaveBeenCalled();
    }

    ctrl.unmount();
  });

  it.each([
    ["ok", OK_SUMMARY],
    ["failed", FAILED_SUMMARY],
    ["skipped", SKIPPED_SUMMARY],
  ])("sends no automatic request when the first body has a summary object with status %s", async (_status, summary) => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    await endedCall(harness, ctrl);
    await manualLoad(harness, ctrl, 200, { ...BODY_WITH_NO_SUMMARY, summary });
    expect(ctrl.getSnapshot().transcriptStatus).toBe("loaded");

    await vi.advanceTimersByTimeAsync(60000);
    await settle();
    expect(getCount(harness, SESSION_URL)).toBe(1);

    ctrl.unmount();
  });

  it("sends no automatic request when the first body has no key summary", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    await endedCall(harness, ctrl);
    await manualLoad(harness, ctrl, 200, BODY_WITH_NO_SUMMARY);
    expect(ctrl.getSnapshot().transcriptStatus).toBe("loaded");

    await vi.advanceTimersByTimeAsync(60000);
    await settle();
    expect(getCount(harness, SESSION_URL)).toBe(1);

    ctrl.unmount();
  });

  it("sends no automatic request after a load error (HTTP 500)", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    await endedCall(harness, ctrl);
    await manualLoad(harness, ctrl, 500, { error: "internal" });
    expect(ctrl.getSnapshot().transcriptStatus).toBe("error");

    await vi.advanceTimersByTimeAsync(60000);
    await settle();
    expect(getCount(harness, SESSION_URL)).toBe(1);

    ctrl.unmount();
  });

  it("sends the token only in the URL of the automatic request", async () => {
    const harness = setupMocks();
    harness.fetchMock.mockResolvedValueOnce(
      response(201, {
        session_id: SESSION_ID,
        token: TOKEN,
        token_expires_at: 1767225600000,
      }),
    );
    const ctrl = new VoiceCallController();
    await endedCall(harness, ctrl);
    await manualLoad(harness, ctrl, 200, NULL_BODY);
    mockGet(harness, 200, NULL_BODY);
    await vi.advanceTimersByTimeAsync(DELAY_MS);
    await settle();

    const getCalls = harness.fetchMock.mock.calls.filter((call) => call[0] !== "/sessions");
    expect(getCalls).toEqual([
      [TOKEN_URL],
      [TOKEN_COST_URL, WITH_SIGNAL],
      [TOKEN_URL],
      [TOKEN_COST_URL, WITH_SIGNAL],
    ]);

    ctrl.unmount();
  });

  it("clears the timer when a new call starts before 3000 ms, and the new call gets its own timer", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    await endedCall(harness, ctrl);
    await manualLoad(harness, ctrl, 200, NULL_BODY);
    await vi.advanceTimersByTimeAsync(1000);

    harness.fetchMock.mockResolvedValueOnce(response(201, { session_id: NEW_SESSION_ID }));
    await endedCall(harness, ctrl, NEW_SESSION_ID);
    expect(ctrl.getSnapshot().sessionId).toBe(NEW_SESSION_ID);
    expect(ctrl.getSnapshot().transcriptStatus).toBe("idle");
    await vi.advanceTimersByTimeAsync(60000);
    await settle();
    expect(getCount(harness, SESSION_URL)).toBe(1);

    await manualLoad(harness, ctrl, 200, { ...bodyFor(NEW_SESSION_ID), summary: null });
    mockGet(harness, 200, { ...bodyFor(NEW_SESSION_ID), summary: null });
    await vi.advanceTimersByTimeAsync(DELAY_MS);
    await settle();
    expect(getCount(harness, NEW_SESSION_URL)).toBe(2);
    await vi.advanceTimersByTimeAsync(60000);
    expect(getCount(harness, NEW_SESSION_URL)).toBe(2);
    expect(getCount(harness, SESSION_URL)).toBe(1);

    ctrl.unmount();
  });

  it("ignores a late automatic response after a new call starts", async () => {
    const harness = setupMocks();
    const ctrl = new VoiceCallController();
    await endedCall(harness, ctrl);
    await manualLoad(harness, ctrl, 200, NULL_BODY);

    let resolveLate: (value: MockResponse) => void = () => {};
    harness.fetchMock.mockReturnValueOnce(
      new Promise<MockResponse>((resolve) => {
        resolveLate = resolve;
      }),
    );
    await vi.advanceTimersByTimeAsync(DELAY_MS);
    await settle();
    expect(getCount(harness, SESSION_URL)).toBe(2);

    harness.fetchMock.mockResolvedValueOnce(response(201, { session_id: NEW_SESSION_ID }));
    await ctrl.startCall();
    expect(ctrl.getSnapshot().transcriptStatus).toBe("idle");

    resolveLate(response(200, OK_BODY));
    await settle();
    expect(ctrl.getSnapshot().transcriptData).toBeNull();
    expect(ctrl.getSnapshot().transcriptStatus).toBe("idle");

    ctrl.unmount();
  });
});

describe("VoiceCallController (the cost of the saved call)", () => {
  const SESSION_ID = COST_KNOWN.session_id;
  const NEW_SESSION_ID = "22222222-2222-4222-8222-222222222222";
  const SESSION_URL = `/sessions/${SESSION_ID}`;
  const COST_URL = `/sessions/${SESSION_ID}/cost`;
  const DELAY_MS = 3000;
  const TOKEN = "v1.1767225600000.Ab+c/d=e&f?g#h";
  const ENCODED_TOKEN = "v1.1767225600000.Ab%2Bc%2Fd%3De%26f%3Fg%23h";

  const OK_SUMMARY = {
    status: "ok",
    intent: "Check an order",
    orders: [{ order_id: "1042", status: "shipped" }],
    result: "The agent gave the status of order 1042.",
    follow_up: null,
    model: "fake:summary",
    prompt_version: "summary-v1",
    reason: null,
    created_at: 6000,
  };

  /** The cost after the server stored the usage of the summary request. */
  const LATER_COST: CallCostBody = { ...COST_KNOWN, total_usd: 0.0567, usd_per_minute: 0.5916 };

  interface MockResponse {
    ok: boolean;
    status: number;
    json: () => Promise<unknown>;
  }
  type Reply = () => Promise<MockResponse>;

  function reply(status: number, body: unknown): Reply {
    return async () => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });
  }

  const rejectedFetch: Reply = () => Promise.reject(new Error("network down"));

  /** A reply that stays open until resolve(). It ignores the abort signal, so a late result can come. */
  function openReply(): { reply: Reply; resolve: (status: number, body: unknown) => Promise<void> } {
    let settleReply: (value: MockResponse) => void = () => {};
    const pending = new Promise<MockResponse>((resolve) => {
      settleReply = resolve;
    });
    return {
      reply: () => pending,
      resolve: async (status, body) => {
        settleReply(await reply(status, body)());
        await settle();
      },
    };
  }

  function sessionReply(summary: unknown, sessionId: string = SESSION_ID): Reply {
    return reply(200, {
      session: {
        id: sessionId,
        started_at: 1000,
        ended_at: 5000,
        end_reason: "user_end_call",
        timezone: "UTC",
        config: {},
      },
      transcript: [],
      metrics: [],
      errors: [],
      summary,
    });
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 6; i += 1) {
      await vi.advanceTimersByTimeAsync(0);
    }
  }

  interface Replies {
    /** The replies of POST /sessions, in sequence. */
    readonly posts?: Reply[];
    /** The replies of GET /sessions/<id>, in sequence. */
    readonly sessions: Reply[];
    /** The replies of GET /sessions/<id>/cost, in sequence. */
    readonly costs: Reply[];
  }

  /** Gives each request the next reply of its route. A request with no reply left gets HTTP 599. */
  function setupRoutes(replies: Replies): ControllerTestHarness {
    const harness = setupMocks();
    const posts = [...(replies.posts ?? [])];
    const sessions = [...replies.sessions];
    const costs = [...replies.costs];
    harness.fetchMock.mockImplementation((url: string) => {
      if (url === "/sessions") {
        return (posts.shift() ?? reply(201, { session_id: SESSION_ID }))();
      }
      const queue = url.split("?")[0]!.endsWith("/cost") ? costs : sessions;
      return (queue.shift() ?? reply(599, null))();
    });
    return harness;
  }

  /** Starts a call, ends it and closes its socket. */
  async function runCall(
    harness: ControllerTestHarness,
    ctrl: VoiceCallController,
    sessionId: string = SESSION_ID,
  ): Promise<void> {
    await ctrl.startCall();
    const ws = harness.sockets.at(-1)!;
    ws.readyState = 1;
    ws.onopen?.(new Event("open"));
    sendServerJson(ws, {
      type: "session_ready",
      session_id: sessionId,
      protocol_version: PROTOCOL_VERSION,
      timezone: "UTC",
    });
    sendServerJson(ws, { type: "call_ended", reason: "user_end_call" });
    ws.close(1000, "");
    await settle();
  }

  async function endedCall(
    replies: Replies,
  ): Promise<{ harness: ControllerTestHarness; ctrl: VoiceCallController }> {
    const harness = setupRoutes(replies);
    const ctrl = new VoiceCallController();
    await runCall(harness, ctrl);
    return { harness, ctrl };
  }

  function getCalls(harness: ControllerTestHarness): unknown[][] {
    return harness.fetchMock.mock.calls.filter((call) => call[0] !== "/sessions");
  }

  function getUrls(harness: ControllerTestHarness): unknown[] {
    return getCalls(harness).map((call) => call[0]);
  }

  /** For each cost request, in sequence: true if its signal is aborted. */
  function abortedCosts(harness: ControllerTestHarness): boolean[] {
    return getCalls(harness)
      .filter((call) => call[1] !== undefined)
      .map((call) => (call[1] as { signal: AbortSignal }).signal.aborted);
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("sends one cost request after a load with a summary object, and no more in the next 60000 ms", async () => {
    const { harness, ctrl } = await endedCall({
      sessions: [sessionReply(OK_SUMMARY)],
      costs: [reply(200, COST_KNOWN)],
    });
    expect(ctrl.getSnapshot().callCost).toEqual({ kind: "idle" });
    expect(getCalls(harness)).toEqual([]);

    await ctrl.loadTranscript();
    await settle();
    expect(getCalls(harness)).toEqual([[SESSION_URL], [COST_URL, WITH_SIGNAL]]);
    expect(ctrl.getSnapshot().callCost).toEqual({ kind: "ready", cost: COST_KNOWN });

    await vi.advanceTimersByTimeAsync(60000);
    expect(getCalls(harness)).toEqual([[SESSION_URL], [COST_URL, WITH_SIGNAL]]);

    ctrl.unmount();
  });

  it("sends the cost request again after the second summary request, and the second cost replaces the first", async () => {
    const { harness, ctrl } = await endedCall({
      sessions: [sessionReply(null), sessionReply(OK_SUMMARY)],
      costs: [reply(200, COST_KNOWN), reply(200, LATER_COST)],
    });
    await ctrl.loadTranscript();
    await vi.advanceTimersByTimeAsync(DELAY_MS - 1);
    expect(getUrls(harness)).toEqual([SESSION_URL, COST_URL]);
    expect(ctrl.getSnapshot().callCost).toEqual({ kind: "ready", cost: COST_KNOWN });

    await vi.advanceTimersByTimeAsync(1);
    await settle();
    const fourCalls = [
      [SESSION_URL],
      [COST_URL, WITH_SIGNAL],
      [SESSION_URL],
      [COST_URL, WITH_SIGNAL],
    ];
    expect(getCalls(harness)).toEqual(fourCalls);
    expect(ctrl.getSnapshot().callCost).toEqual({ kind: "ready", cost: LATER_COST });

    await vi.advanceTimersByTimeAsync(60000);
    expect(getCalls(harness)).toEqual(fourCalls);

    ctrl.unmount();
  });

  it("does not delay the transcript or the late summary while a cost request is open", async () => {
    const firstCost = openReply();
    const { harness, ctrl } = await endedCall({
      sessions: [sessionReply(null), sessionReply(OK_SUMMARY)],
      costs: [firstCost.reply, openReply().reply],
    });
    // If loadTranscript waited for the cost, this await would not end.
    await ctrl.loadTranscript();
    expect(ctrl.getSnapshot().transcriptStatus).toBe("loaded");
    expect(ctrl.getSnapshot().callCost).toEqual({ kind: "idle" });
    expect(abortedCosts(harness)).toEqual([false]);

    await vi.advanceTimersByTimeAsync(DELAY_MS);
    await settle();
    expect(ctrl.getSnapshot().transcriptData?.summary).toEqual(OK_SUMMARY);
    expect(ctrl.getSnapshot().callCost).toEqual({ kind: "idle" });
    expect(abortedCosts(harness)).toEqual([true, false]);

    const before = ctrl.getSnapshot();
    await firstCost.resolve(200, COST_KNOWN);
    expect(ctrl.getSnapshot()).toBe(before);

    ctrl.unmount();
  });

  const COST_FAILURES: Array<[string, Reply]> = [
    ["a 404", reply(404, { error: "not_found" })],
    ["HTTP 500", reply(500, { error: "internal" })],
    ["a rejected fetch", rejectedFetch],
    ["a body that the parser rejects", reply(200, { ...COST_KNOWN, lines: "none" })],
    ["a body with a different session_id", reply(200, { ...COST_KNOWN, session_id: NEW_SESSION_ID })],
  ];

  it.each(COST_FAILURES)("sets callCost to none and keeps the transcript for %s", async (_name, failure) => {
    const { ctrl } = await endedCall({ sessions: [sessionReply(OK_SUMMARY)], costs: [failure] });
    await ctrl.loadTranscript();
    await settle();

    const snap = ctrl.getSnapshot();
    expect(snap.callCost).toEqual({ kind: "none" });
    expect(snap.transcriptStatus).toBe("loaded");
    expect(snap.transcriptError).toBeNull();
    expect(snap.transcriptData?.summary).toEqual(OK_SUMMARY);

    ctrl.unmount();
  });

  it.each(COST_FAILURES)("keeps the first cost when the second cost request gives %s", async (_name, failure) => {
    const { harness, ctrl } = await endedCall({
      sessions: [sessionReply(null), sessionReply(null)],
      costs: [reply(200, COST_KNOWN), failure],
    });
    await ctrl.loadTranscript();
    await settle();
    const before = ctrl.getSnapshot();
    expect(before.callCost).toEqual({ kind: "ready", cost: COST_KNOWN });

    await vi.advanceTimersByTimeAsync(DELAY_MS);
    await settle();
    expect(getUrls(harness)).toEqual([SESSION_URL, COST_URL, SESSION_URL, COST_URL]);
    expect(ctrl.getSnapshot()).toBe(before);

    ctrl.unmount();
  });

  it("sends the token only in the URL of each cost request", async () => {
    const { harness, ctrl } = await endedCall({
      posts: [reply(201, { session_id: SESSION_ID, token: TOKEN, token_expires_at: 1767225600000 })],
      sessions: [sessionReply(null), sessionReply(OK_SUMMARY)],
      costs: [reply(200, COST_KNOWN), reply(200, LATER_COST)],
    });
    await ctrl.loadTranscript();
    await vi.advanceTimersByTimeAsync(DELAY_MS);
    await settle();

    const costCalls = getCalls(harness).filter((call) => call[1] !== undefined);
    expect(costCalls).toEqual([
      [`${COST_URL}?token=${ENCODED_TOKEN}`, WITH_SIGNAL],
      [`${COST_URL}?token=${ENCODED_TOKEN}`, WITH_SIGNAL],
    ]);
    for (const call of costCalls) {
      expect(Object.keys(call[1] as object)).toEqual(["signal"]);
    }
    expect(ctrl.getSnapshot().callCost).toEqual({ kind: "ready", cost: LATER_COST });
    const json = JSON.stringify(ctrl.getSnapshot());
    expect(json).not.toContain(TOKEN);
    expect(json).not.toContain(ENCODED_TOKEN);

    ctrl.unmount();
  });

  it.each<[string, Reply]>([
    ["HTTP 500", reply(500, { error: "internal" })],
    ["a rejected fetch", rejectedFetch],
    ["a body that the schema rejects", reply(200, { session: null })],
  ])("sends no cost request after a load that fails with %s", async (_name, failure) => {
    const { harness, ctrl } = await endedCall({ sessions: [failure], costs: [] });
    await ctrl.loadTranscript();
    await vi.advanceTimersByTimeAsync(60000);
    expect(ctrl.getSnapshot().transcriptStatus).toBe("error");
    expect(ctrl.getSnapshot().callCost).toEqual({ kind: "idle" });
    expect(getCalls(harness)).toEqual([[SESSION_URL]]);

    ctrl.unmount();
  });

  it("aborts the open cost request at unmount, and a late cost result changes nothing", async () => {
    const cost = openReply();
    const { harness, ctrl } = await endedCall({
      sessions: [sessionReply(OK_SUMMARY)],
      costs: [cost.reply],
    });
    await ctrl.loadTranscript();
    expect(abortedCosts(harness)).toEqual([false]);
    ctrl.unmount();
    expect(abortedCosts(harness)).toEqual([true]);

    const before = ctrl.getSnapshot();
    await cost.resolve(200, COST_KNOWN);
    expect(ctrl.getSnapshot()).toBe(before);
    expect(before.callCost).toEqual({ kind: "idle" });
  });

  it("aborts the open cost request when a new call starts, and a late cost result changes nothing", async () => {
    const cost = openReply();
    const { harness, ctrl } = await endedCall({
      posts: [
        reply(201, { session_id: SESSION_ID }),
        reply(201, { session_id: NEW_SESSION_ID }),
      ],
      sessions: [sessionReply(OK_SUMMARY)],
      costs: [cost.reply],
    });
    await ctrl.loadTranscript();
    expect(abortedCosts(harness)).toEqual([false]);

    await runCall(harness, ctrl, NEW_SESSION_ID);
    expect(abortedCosts(harness)).toEqual([true]);
    const before = ctrl.getSnapshot();
    await cost.resolve(200, COST_KNOWN);
    expect(ctrl.getSnapshot()).toBe(before);
    expect(before.sessionId).toBe(NEW_SESSION_ID);
    expect(before.callCost).toEqual({ kind: "idle" });

    ctrl.unmount();
  });

  it("sets callCost to idle when a new call starts", async () => {
    const { ctrl } = await endedCall({
      sessions: [sessionReply(OK_SUMMARY)],
      costs: [reply(200, COST_KNOWN)],
    });
    await ctrl.loadTranscript();
    await settle();
    expect(ctrl.getSnapshot().callCost).toEqual({ kind: "ready", cost: COST_KNOWN });

    const starting = ctrl.startCall();
    expect(ctrl.getSnapshot().callCost).toEqual({ kind: "idle" });
    await starting;

    ctrl.unmount();
  });

  it("sends no second cost request for the old session when a new call starts before the second session request settles", async () => {
    const secondSession = openReply();
    const { harness, ctrl } = await endedCall({
      posts: [
        reply(201, { session_id: SESSION_ID }),
        reply(201, { session_id: NEW_SESSION_ID }),
      ],
      sessions: [sessionReply(null), secondSession.reply],
      costs: [reply(200, COST_KNOWN)],
    });
    await ctrl.loadTranscript();
    await vi.advanceTimersByTimeAsync(DELAY_MS);
    await settle();
    expect(getUrls(harness)).toEqual([SESSION_URL, COST_URL, SESSION_URL]);

    await runCall(harness, ctrl, NEW_SESSION_ID);
    const { json } = await sessionReply(OK_SUMMARY)();
    await secondSession.resolve(200, await json());
    await vi.advanceTimersByTimeAsync(60000);
    expect(getUrls(harness)).toEqual([SESSION_URL, COST_URL, SESSION_URL]);
    expect(ctrl.getSnapshot().callCost).toEqual({ kind: "idle" });

    ctrl.unmount();
  });
});
