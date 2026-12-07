import {
  AGENT_AUDIO_KIND,
  MIC_FRAME_BYTES,
  PROTOCOL_VERSION,
  encodeAgentAudioFrame,
} from "@amadeus/protocol";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVoiceCall } from "./useVoiceCall.js";

vi.mock("@ricky0123/vad-web", () => ({
  MicVAD: {
    new: vi.fn(async () => ({
      start: vi.fn(async () => {}),
      destroy: vi.fn(async () => {}),
    })),
  },
}));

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

function getWorkletNodes(harness: TestHarness): {
  captureNode: MockWorkletNodeInstance;
  playbackNode: MockWorkletNodeInstance;
} {
  const captureNode = harness.workletNodes.find(
    (n) => n.name === "capture-processor",
  )!;
  const playbackNode = harness.workletNodes.find(
    (n) => n.name === "playback-processor",
  )!;
  return { captureNode, playbackNode };
}

function openAndReadySocket(ws: MockWebSocketInstance): void {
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
  ws.onmessage?.({
    data: JSON.stringify({ type: "state", state: "LISTENING" }),
  } as MessageEvent<unknown>);
}

function emitWorkletFrame(
  captureNode: MockWorkletNodeInstance,
  seq: number,
): void {
  captureNode.port.onmessage?.({
    data: {
      type: "frame",
      seq,
      pcm16Le: new Uint8Array(MIC_FRAME_BYTES),
    },
  } as MessageEvent<unknown>);
}

describe("useVoiceCall", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
  });

  afterEach(() => {
    vi.restoreAllMocks();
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

  it("starts muted when echoMode is true and toggles playback gain between 0 and 1 (F1)", async () => {
    const harness = setupBrowserMocks();
    const { result } = renderHook(() => useVoiceCall({ echoMode: true }));

    expect(result.current.outputMuted).toBe(true);

    await act(async () => {
      await result.current.startCall();
    });

    const playbackGain = harness.audioContexts[1]?.gains[0];
    expect(playbackGain?.gain.value).toBe(0);

    act(() => {
      result.current.toggleMute();
    });
    expect(result.current.outputMuted).toBe(false);
    expect(playbackGain?.gain.value).toBe(1);

    act(() => {
      result.current.toggleMute();
    });
    expect(result.current.outputMuted).toBe(true);
    expect(playbackGain?.gain.value).toBe(0);
  });

  it("starts unmuted when echoMode is false and sets Disconnected when socket drops (F1)", async () => {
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
      openAndReadySocket(ws);
    });
    expect(result.current.connectionStatus).toBe("connected");

    act(() => {
      ws.readyState = 3;
      ws.onclose?.({ code: 1006, reason: "" } as CloseEvent);
    });

    expect(result.current.connectionStatus).toBe("disconnected");
    expect(result.current.serverState).toBe("ENDED");
  });

  it("sends session_start with protocol_version 1 and the resolved IANA timezone", async () => {
    const harness = setupBrowserMocks();
    const originalDateTimeFormat = Intl.DateTimeFormat;
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (
      this: unknown,
      locales?: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions,
    ) {
      if (!locales && !options) {
        return {
          resolvedOptions: () => ({ timeZone: "Asia/Kolkata" }),
        } as unknown as Intl.DateTimeFormat;
      }
      return new originalDateTimeFormat(locales, options);
    } as unknown as typeof Intl.DateTimeFormat);

    const { result } = renderHook(() => useVoiceCall({ echoMode: true }));
    await act(async () => {
      await result.current.startCall();
    });

    const ws = harness.sockets[0]!;
    act(() => {
      ws.readyState = 1;
      ws.onopen?.(new Event("open"));
    });

    expect(ws.sent).toHaveLength(1);
    expect(JSON.parse(ws.sent[0] as string)).toEqual({
      type: "session_start",
      timezone: "Asia/Kolkata",
      protocol_version: PROTOCOL_VERSION,
    });
  });

  it("falls back to UTC timezone in session_start when resolvedOptions().timeZone is empty", async () => {
    const harness = setupBrowserMocks();
    const originalDateTimeFormat = Intl.DateTimeFormat;
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (
      this: unknown,
      locales?: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions,
    ) {
      if (!locales && !options) {
        return {
          resolvedOptions: () => ({ timeZone: "" }),
        } as unknown as Intl.DateTimeFormat;
      }
      return new originalDateTimeFormat(locales, options);
    } as unknown as typeof Intl.DateTimeFormat);

    const { result } = renderHook(() => useVoiceCall({ echoMode: true }));
    await act(async () => {
      await result.current.startCall();
    });

    const ws = harness.sockets[0]!;
    act(() => {
      ws.readyState = 1;
      ws.onopen?.(new Event("open"));
    });

    expect(JSON.parse(ws.sent[0] as string)).toEqual({
      type: "session_start",
      timezone: "UTC",
      protocol_version: PROTOCOL_VERSION,
    });
  });

  it("falls back to UTC timezone in session_start when resolvedOptions().timeZone is invalid", async () => {
    const harness = setupBrowserMocks();
    const originalDateTimeFormat = Intl.DateTimeFormat;
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (
      this: unknown,
      locales?: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions,
    ) {
      if (!locales && !options) {
        return {
          resolvedOptions: () => ({ timeZone: "Mars/Olympus" }),
        } as unknown as Intl.DateTimeFormat;
      }
      return new originalDateTimeFormat(locales, options);
    } as unknown as typeof Intl.DateTimeFormat);

    const { result } = renderHook(() => useVoiceCall({ echoMode: true }));
    await act(async () => {
      await result.current.startCall();
    });

    const ws = harness.sockets[0]!;
    act(() => {
      ws.readyState = 1;
      ws.onopen?.(new Event("open"));
    });

    expect(JSON.parse(ws.sent[0] as string)).toEqual({
      type: "session_start",
      timezone: "UTC",
      protocol_version: PROTOCOL_VERSION,
    });
  });

  it("drops frames before session_ready without sending them and counts preReadyDropped (F5)", async () => {
    const harness = setupBrowserMocks();
    const { result } = renderHook(() => useVoiceCall({ echoMode: true }));

    await act(async () => {
      await result.current.startCall();
    });

    const ws = harness.sockets[0]!;
    const { captureNode } = getWorkletNodes(harness);

    act(() => {
      emitWorkletFrame(captureNode, 0);
      emitWorkletFrame(captureNode, 1);
      emitWorkletFrame(captureNode, 2);
    });
    expect(ws.sent).toHaveLength(0);

    act(() => {
      openAndReadySocket(ws);
    });
    expect(result.current.telemetry.preReadyDropped).toBe(3);
    expect(result.current.telemetry.framesSent).toBe(0);

    act(() => {
      emitWorkletFrame(captureNode, 3);
    });
    expect(ws.sent).toHaveLength(2);
    expect(ws.sent[1]).toBeInstanceOf(Uint8Array);
  });

  it("sets ws.binaryType to arraybuffer and tracks current and max ws.bufferedAmount (F7)", async () => {
    const harness = setupBrowserMocks();
    const { result } = renderHook(() => useVoiceCall({ echoMode: true }));

    await act(async () => {
      await result.current.startCall();
    });

    const ws = harness.sockets[0]!;
    expect(ws.binaryType).toBe("arraybuffer");

    const { captureNode } = getWorkletNodes(harness);
    act(() => {
      openAndReadySocket(ws);
      ws.bufferedAmount = 1920;
      emitWorkletFrame(captureNode, 0);
      ws.bufferedAmount = 640;
      emitWorkletFrame(captureNode, 1);
    });

    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(result.current.telemetry.framesSent).toBe(2);
    expect(result.current.telemetry.wsBufferedAmount).toBe(640);
    expect(result.current.telemetry.maxWsBufferedAmount).toBe(1920);
  });

  it("flushes playback on audio_start turn_id, drops duplicate seq, and flushes on new turn_id in frame header (F2, F3)", async () => {
    const harness = setupBrowserMocks();
    const { result } = renderHook(() => useVoiceCall({ echoMode: true }));

    await act(async () => {
      await result.current.startCall();
    });

    const ws = harness.sockets[0]!;
    const { playbackNode } = getWorkletNodes(harness);
    act(() => {
      openAndReadySocket(ws);
    });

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
      ws.onmessage?.({ data: frame1.buffer.slice(0) } as MessageEvent<unknown>);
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

    const pushCalls = playbackNode.port.postMessage.mock.calls.filter(
      (call) => (call[0] as { type?: string } | undefined)?.type === "push",
    );
    expect(pushCalls).toHaveLength(2);

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current.telemetry.playbackDuplicates).toBe(1);
    expect(result.current.telemetry.playbackFramesReceived).toBe(2);
  });

  it("sends end_call on End Call, closes socket with 1000, stops playback, and sets Disconnected and ENDED", async () => {
    const harness = setupBrowserMocks();
    const { result } = renderHook(() => useVoiceCall({ echoMode: true }));

    await act(async () => {
      await result.current.startCall();
    });

    const ws = harness.sockets[0]!;
    const { playbackNode } = getWorkletNodes(harness);
    act(() => {
      openAndReadySocket(ws);
    });
    expect(result.current.connectionStatus).toBe("connected");
    expect(result.current.serverState).toBe("LISTENING");

    await act(async () => {
      result.current.endCall();
    });

    expect(JSON.parse(ws.sent[1] as string)).toEqual({ type: "end_call" });
    expect(playbackNode.port.postMessage).toHaveBeenCalledWith({ type: "stop" });
    expect(playbackNode.disconnect).toHaveBeenCalledTimes(1);
    expect(harness.audioContexts[1]?.close).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(300);
    });

    expect(ws.close).toHaveBeenCalledWith(1000, "user_end_call");
    expect(result.current.connectionStatus).toBe("disconnected");
    expect(result.current.serverState).toBe("ENDED");
  });

  it("computes startDelayMs with a fake clock as first worklet frame time minus Start Call click time", async () => {
    const harness = setupBrowserMocks();
    const { result } = renderHook(() => useVoiceCall({ echoMode: true }));

    await act(async () => {
      await result.current.startCall();
    });

    const ws = harness.sockets[0]!;
    const { captureNode } = getWorkletNodes(harness);
    act(() => {
      openAndReadySocket(ws);
      vi.advanceTimersByTime(370);
      emitWorkletFrame(captureNode, 0);
      vi.advanceTimersByTime(630);
    });

    expect(result.current.telemetry.startDelayMs).toBe(370);
  });

  it("computes driftFrames as 0 at the first frame and at each 1 s sample even when the first frame arrives late (F16)", async () => {
    const harness = setupBrowserMocks();
    const { result } = renderHook(() => useVoiceCall({ echoMode: true }));

    await act(async () => {
      await result.current.startCall();
    });

    const ws = harness.sockets[0]!;
    const { captureNode } = getWorkletNodes(harness);
    act(() => {
      openAndReadySocket(ws);
    });

    // Delay 500 ms before the first worklet frame (late start): driftFrames must be 0 at frame 0.
    act(() => {
      vi.advanceTimersByTime(500);
      emitWorkletFrame(captureNode, 0);
    });
    expect(result.current.telemetry.startDelayMs).toBe(500);
    expect(result.current.telemetry.driftFrames).toBe(0);
    expect(result.current.telemetry.minDriftFrames).toBe(0);
    expect(result.current.telemetry.maxDriftFrames).toBe(0);

    // Emit 75 frames at 20 ms pace across the t = 2000 ms and t = 3000 ms 1 s ticks.
    act(() => {
      for (let seq = 1; seq <= 75; seq += 1) {
        vi.advanceTimersByTime(19);
        emitWorkletFrame(captureNode, seq);
        vi.advanceTimersByTime(1);
      }
    });

    expect(result.current.telemetry.driftFrames).toBe(0);
    expect(result.current.telemetry.minDriftFrames).toBe(0);
    expect(result.current.telemetry.maxDriftFrames).toBe(0);
  });

  it("reports driftFrames -10 with matching min and max when 10 worklet frames are missing mid-run (F16)", async () => {
    const harness = setupBrowserMocks();
    const { result } = renderHook(() => useVoiceCall({ echoMode: true }));

    await act(async () => {
      await result.current.startCall();
    });

    const ws = harness.sockets[0]!;
    const { captureNode } = getWorkletNodes(harness);
    act(() => {
      openAndReadySocket(ws);
      emitWorkletFrame(captureNode, 0);
    });
    expect(result.current.telemetry.driftFrames).toBe(0);

    // Second 1 (0..1000 ms): 50 more frames (seq 1..50 -> 51 total) -> driftFrames = 0
    act(() => {
      for (let seq = 1; seq <= 50; seq += 1) {
        vi.advanceTimersByTime(19);
        emitWorkletFrame(captureNode, seq);
        vi.advanceTimersByTime(1);
      }
    });
    expect(result.current.telemetry.driftFrames).toBe(0);

    // Second 2 (1000..2000 ms): 200 ms gap (10 missing worklet frames), then 40 frames -> driftFrames = -10
    act(() => {
      vi.advanceTimersByTime(200);
      for (let seq = 51; seq <= 90; seq += 1) {
        vi.advanceTimersByTime(19);
        emitWorkletFrame(captureNode, seq);
        vi.advanceTimersByTime(1);
      }
    });
    expect(result.current.telemetry.driftFrames).toBe(-10);
    expect(result.current.telemetry.minDriftFrames).toBe(-10);
    expect(result.current.telemetry.maxDriftFrames).toBe(0);

    // Second 3 (2000..3000 ms): 50 normal frames -> cumulative driftFrames stays -10
    act(() => {
      for (let seq = 91; seq <= 140; seq += 1) {
        vi.advanceTimersByTime(19);
        emitWorkletFrame(captureNode, seq);
        vi.advanceTimersByTime(1);
      }
    });
    expect(result.current.telemetry.driftFrames).toBe(-10);
    expect(result.current.telemetry.minDriftFrames).toBe(-10);
    expect(result.current.telemetry.maxDriftFrames).toBe(0);
  });
});
