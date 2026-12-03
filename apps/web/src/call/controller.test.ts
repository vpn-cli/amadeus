import {
  AGENT_AUDIO_KIND,
  MIC_FRAME_BYTES,
  PROTOCOL_VERSION,
  encodeAgentAudioFrame,
} from "@amadeus/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceCallController, resolveInitialMode } from "./controller.js";

interface MockPort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage: ReturnType<typeof vi.fn>;
}

interface MockAudioContextInstance {
  sampleRate: number;
  state: AudioContextState;
  outputLatency?: number;
  baseLatency?: number;
  destination: Record<string, never>;
  resume: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  audioWorklet: { addModule: ReturnType<typeof vi.fn> };
  createMediaStreamSource: ReturnType<typeof vi.fn>;
  createGain: ReturnType<typeof vi.fn>;
  gains: Array<{ gain: { value: number } }>;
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
    state: AudioContextState = "suspended";
    outputLatency?: number;
    baseLatency?: number;
    destination = {};
    gains: Array<{ gain: { value: number } }> = [];
    audioWorklet = {
      addModule: vi.fn().mockResolvedValue(undefined),
    };
    createMediaStreamSource = vi.fn(() => ({
      connect: vi.fn(),
      disconnect: vi.fn(),
    }));
    createGain = vi.fn(() => {
      const gain = {
        gain: { value: 1 },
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
});
