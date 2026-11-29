import {
  AGENT_AUDIO_KIND,
  MIC_FRAME_BYTES,
  PROTOCOL_VERSION,
  encodeAgentAudioFrame,
} from "@amadeus/protocol";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVoiceCall } from "./useVoiceCall.js";

interface MockPort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage: ReturnType<typeof vi.fn>;
}

interface MockGainNode {
  gain: { value: number };
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
}

interface MockAudioContextInstance {
  sampleRate: number;
  state: AudioContextState;
  destination: Record<string, never>;
  resume: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  audioWorklet: {
    addModule: ReturnType<typeof vi.fn>;
  };
  createMediaStreamSource: ReturnType<typeof vi.fn>;
  createGain: ReturnType<typeof vi.fn>;
  gains: MockGainNode[];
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

interface TestHarness {
  audioContexts: MockAudioContextInstance[];
  workletNodes: MockWorkletNodeInstance[];
  sockets: MockWebSocketInstance[];
  trackStop: ReturnType<typeof vi.fn>;
  fetchMock: ReturnType<typeof vi.fn>;
  getUserMediaMock: ReturnType<typeof vi.fn>;
  setResumeState: (index: number, nextState: AudioContextState) => void;
}

function setupBrowserMocks(): TestHarness {
  const audioContexts: MockAudioContextInstance[] = [];
  const workletNodes: MockWorkletNodeInstance[] = [];
  const sockets: MockWebSocketInstance[] = [];
  const resumeStates = new Map<number, AudioContextState>();
  const trackStop = vi.fn();

  class FakeAudioContext {
    sampleRate: number;
    state: AudioContextState = "suspended";
    destination = {};
    gains: MockGainNode[] = [];
    audioWorklet = {
      addModule: vi.fn().mockResolvedValue(undefined),
    };
    createMediaStreamSource = vi.fn(() => ({
      connect: vi.fn(),
      disconnect: vi.fn(),
    }));
    createGain = vi.fn(() => {
      const gain: MockGainNode = {
        gain: { value: 1 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      };
      this.gains.push(gain);
      return gain;
    });
    resume: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;

    constructor(opts?: AudioContextOptions) {
      const idx = audioContexts.length;
      this.sampleRate = opts?.sampleRate ?? 48000;
      this.resume = vi.fn(async () => {
        this.state = resumeStates.get(idx) ?? "running";
      });
      this.close = vi.fn(async () => {
        this.state = "closed";
      });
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

  const getUserMediaMock = vi.fn().mockResolvedValue({
    getTracks: () => [{ stop: trackStop }],
  });

  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 201,
    json: async () => ({ session_id: "sess-123" }),
  });

  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("fetch", fetchMock);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: getUserMediaMock },
  });

  return {
    audioContexts,
    workletNodes,
    sockets,
    trackStop,
    fetchMock,
    getUserMediaMock,
    setResumeState(index: number, nextState: AudioContextState) {
      resumeStates.set(index, nextState);
    },
  };
}

describe("useVoiceCall", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("creates both AudioContexts synchronously before await and closes both if mic permission is denied (F6)", async () => {
    const harness = setupBrowserMocks();
    let rejectMic!: (reason?: unknown) => void;
    harness.getUserMediaMock.mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectMic = reject;
      }),
    );

    const { result } = renderHook(() => useVoiceCall({ echoMode: true }));

    let pendingStart!: Promise<void>;
    act(() => {
      pendingStart = result.current.startCall();
    });

    // Both AudioContexts must already exist before getUserMedia settles.
    expect(harness.audioContexts).toHaveLength(2);
    expect(harness.audioContexts[0]?.sampleRate).toBe(48000);
    expect(harness.audioContexts[1]?.sampleRate).toBe(24000);
    expect(harness.fetchMock).not.toHaveBeenCalled();

    await act(async () => {
      rejectMic(new DOMException("Permission denied", "NotAllowedError"));
      await pendingStart;
    });

    expect(harness.audioContexts[0]?.close).toHaveBeenCalledTimes(1);
    expect(harness.audioContexts[1]?.close).toHaveBeenCalledTimes(1);
    expect(harness.fetchMock).not.toHaveBeenCalled();
    expect(result.current.connectionStatus).toBe("idle");
    expect(result.current.errorMessage).toMatch(/Microphone permission was denied/i);
  });

  it("shows an error, closes contexts, and skips POST /sessions when an AudioContext stays suspended after resume() (F6)", async () => {
    const harness = setupBrowserMocks();
    harness.setResumeState(1, "suspended");

    const { result } = renderHook(() => useVoiceCall({ echoMode: true }));

    await act(async () => {
      await result.current.startCall();
    });

    expect(harness.audioContexts[0]?.resume).toHaveBeenCalledTimes(1);
    expect(harness.audioContexts[1]?.resume).toHaveBeenCalledTimes(1);
    expect(harness.audioContexts[0]?.close).toHaveBeenCalledTimes(1);
    expect(harness.audioContexts[1]?.close).toHaveBeenCalledTimes(1);
    expect(harness.trackStop).toHaveBeenCalledTimes(1);
    expect(harness.fetchMock).not.toHaveBeenCalled();
    expect(result.current.connectionStatus).toBe("idle");
    expect(result.current.errorMessage).toMatch(/suspended/i);
  });

  it("handles echoMode mute default (F1), session_ready gate (F5), binaryType/bufferedAmount (F7), drift (F5), and playback turns (F2/F3)", async () => {
    const harness = setupBrowserMocks();
    const { result } = renderHook(() => useVoiceCall({ echoMode: true }));

    expect(result.current.outputMuted).toBe(true);

    await act(async () => {
      await result.current.startCall();
    });

    const playbackGain = harness.audioContexts[1]?.gains[0];
    expect(playbackGain?.gain.value).toBe(0);

    const ws = harness.sockets[0]!;
    expect(ws.binaryType).toBe("arraybuffer");

    // Capture and playback worklets are registered.
    const captureNode = harness.workletNodes.find((n) => n.name === "capture-processor")!;
    const playbackNode = harness.workletNodes.find((n) => n.name === "playback-processor")!;
    expect(captureNode).toBeDefined();
    expect(playbackNode).toBeDefined();

    // Frame emitted before session_ready must be dropped and counted (preReadyDropped).
    act(() => {
      captureNode.port.onmessage?.({
        data: {
          type: "frame",
          seq: 0,
          pcm16Le: new Uint8Array(MIC_FRAME_BYTES),
        },
      } as MessageEvent<unknown>);
    });
    expect(ws.sent).toHaveLength(0);

    // Open socket -> client sends session_start with valid timezone and protocol_version.
    act(() => {
      ws.readyState = 1;
      ws.onopen?.(new Event("open"));
    });
    expect(ws.sent).toHaveLength(1);
    const startPayload = JSON.parse(ws.sent[0] as string) as {
      type: string;
      timezone: string;
      protocol_version: number;
    };
    expect(startPayload.type).toBe("session_start");
    expect(startPayload.protocol_version).toBe(PROTOCOL_VERSION);
    expect(startPayload.timezone.length).toBeGreaterThan(0);

    // Server sends session_ready and state(LISTENING).
    act(() => {
      ws.onmessage?.({
        data: JSON.stringify({
          type: "session_ready",
          session_id: "sess-123",
          protocol_version: 1,
          timezone: "UTC",
        }),
      } as MessageEvent<unknown>);
      ws.onmessage?.({
        data: JSON.stringify({ type: "state", state: "LISTENING" }),
      } as MessageEvent<unknown>);
    });

    expect(result.current.connectionStatus).toBe("connected");
    expect(result.current.serverState).toBe("LISTENING");
    expect(result.current.telemetry.preReadyDropped).toBe(1);

    // Emit frame seq 1 after session_ready -> sent, bufferedAmount tracked.
    ws.bufferedAmount = 1280;
    act(() => {
      captureNode.port.onmessage?.({
        data: {
          type: "frame",
          seq: 1,
          pcm16Le: new Uint8Array(MIC_FRAME_BYTES),
        },
      } as MessageEvent<unknown>);
    });
    expect(ws.sent).toHaveLength(2);

    // Advance 1,000 ms to trigger live drift calculation.
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current.telemetry.framesSent).toBe(1);
    expect(result.current.telemetry.startDelayMs).not.toBeNull();
    expect(result.current.telemetry.driftFrames).not.toBeNull();
    expect(result.current.telemetry.minDriftFrames).not.toBeNull();
    expect(result.current.telemetry.maxDriftFrames).not.toBeNull();
    expect(result.current.telemetry.wsBufferedAmount).toBe(1280);
    expect(result.current.telemetry.maxWsBufferedAmount).toBe(1280);

    // Toggle unmute updates GainNode gain to 1.
    act(() => {
      result.current.toggleMute();
    });
    expect(result.current.outputMuted).toBe(false);
    expect(playbackGain?.gain.value).toBe(1);

    // Receive audio_start(turn 1) + frame seq 0 + duplicate seq 0 + new turn 2 frame without audio_start.
    const pcm24k = new Uint8Array(960);
    const frame1 = encodeAgentAudioFrame(
      { kind: AGENT_AUDIO_KIND, version: PROTOCOL_VERSION, turn_id: 1, seq: 0 },
      pcm24k,
    );
    const frame2Turn2 = encodeAgentAudioFrame(
      { kind: AGENT_AUDIO_KIND, version: PROTOCOL_VERSION, turn_id: 2, seq: 0 },
      pcm24k,
    );

    act(() => {
      ws.onmessage?.({
        data: JSON.stringify({ type: "audio_start", turn_id: 1, kind: "clip", seq: 0 }),
      } as MessageEvent<unknown>);
      ws.onmessage?.({ data: frame1.buffer.slice(0) } as MessageEvent<unknown>);
      ws.onmessage?.({ data: frame1.buffer.slice(0) } as MessageEvent<unknown>); // dup
      ws.onmessage?.({ data: frame2Turn2.buffer.slice(0) } as MessageEvent<unknown>);
    });

    expect(playbackNode.port.postMessage).toHaveBeenCalledWith({
      type: "flush",
      turnId: 1,
    });
    expect(playbackNode.port.postMessage).toHaveBeenCalledWith({
      type: "flush",
      turnId: 2,
    });

    // End Call sends end_call and closes cleanly.
    act(() => {
      result.current.endCall();
    });
    expect(JSON.parse(ws.sent[2] as string)).toEqual({ type: "end_call" });

    act(() => {
      vi.advanceTimersByTime(350);
    });
    expect(ws.close).toHaveBeenCalledWith(1000, "user_end_call");
    expect(result.current.connectionStatus).toBe("disconnected");
  });

  it("starts unmuted when echoMode is false (F1) and sets Disconnected when socket drops", async () => {
    const harness = setupBrowserMocks();
    const { result } = renderHook(() => useVoiceCall({ echoMode: false }));

    expect(result.current.outputMuted).toBe(false);

    await act(async () => {
      await result.current.startCall();
    });

    const playbackGain = harness.audioContexts[1]?.gains[0];
    expect(playbackGain?.gain.value).toBe(1);

    const ws = harness.sockets[0]!;
    act(() => {
      ws.readyState = 1;
      ws.onopen?.(new Event("open"));
      ws.onmessage?.({
        data: JSON.stringify({
          type: "session_ready",
          session_id: "sess-123",
          protocol_version: 1,
          timezone: "UTC",
        }),
      } as MessageEvent<unknown>);
    });
    expect(result.current.connectionStatus).toBe("connected");

    // Simulate unexpected WS drop.
    act(() => {
      ws.readyState = 3;
      ws.onclose?.({ code: 1006, reason: "" } as CloseEvent);
    });

    expect(result.current.connectionStatus).toBe("disconnected");
    expect(result.current.serverState).toBe("ENDED");
  });
});
