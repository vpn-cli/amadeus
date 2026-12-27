import {
  AGENT_AUDIO_KIND,
  PROTOCOL_VERSION,
  ResumeEventSchema,
  encodeAgentAudioFrame,
} from "@amadeus/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CreateMicVadDetectorOptions } from "../audio/vad-detector.js";
import type { BargeInConfig } from "./barge-in.js";
import { VoiceCallController, resolveClientTimezone } from "./controller.js";

// Unit tests of the two-stage barge-in in the call controller (docs/barge-in-two-stage.md).
// The fakes are copies of the fakes of controller.test.ts: a fake WebSocket, fake AudioContexts,
// a fake playback worklet node (port.postMessage is a vi.fn, the test calls port.onmessage) and a
// stubbed fetch. No test uses a real network or an API key. performance.now is mocked.

vi.mock("@ricky0123/vad-web", () => ({
  MicVAD: {
    new: vi.fn(async () => ({
      start: vi.fn(async () => {}),
      destroy: vi.fn(async () => {}),
    })),
  },
}));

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

// ---------------------------------------------------------------------------
// Helpers of this file.

/** The mocked clock of performance.now (ms). */
let nowMs = 0;
/** The mocked time that a worklet "pause" post takes (ms). It gives detect_to_stop_ms in two-stage. */
const PAUSE_POST_MS = 3;
/** The mocked time that a worklet "interrupt" post takes (ms). It gives detect_to_stop_ms in one-stage. */
const INTERRUPT_POST_MS = 7;
const ONSET_AT_MS = 1000;

const SESSION_START = (): Record<string, unknown> => ({
  type: "session_start",
  timezone: resolveClientTimezone(),
  protocol_version: PROTOCOL_VERSION,
});

interface CallFixture {
  readonly ctrl: VoiceCallController;
  readonly ws: MockWebSocketInstance;
  readonly playbackNode: MockWorkletNodeInstance;
  readonly playbackCtx: MockAudioContextInstance;
  readonly gain: MockGainParam;
  readonly vad: CreateMicVadDetectorOptions;
}

async function startReadyCall(bargeIn?: BargeInConfig): Promise<CallFixture> {
  const harness = setupMocks();
  let vadOpts: CreateMicVadDetectorOptions | null = null;
  const ctrl = new VoiceCallController({
    ...(bargeIn !== undefined ? { bargeIn } : {}),
    createVadDetector: async (opts) => {
      vadOpts = opts;
      return { start: async () => {}, destroy: async () => {} };
    },
  });
  await ctrl.startCall();
  const ws = harness.sockets[0]!;
  readySocket(ws);
  const playbackCtx = harness.audioContexts[1]!;
  const playbackNode = harness.workletNodes.find(
    (n) => n.name === "playback-processor",
  )!;
  // Each post of "pause" or "interrupt" moves the mocked clock, so that detect_to_stop_ms is exact.
  playbackNode.port.postMessage.mockImplementation((msg: { type?: string }) => {
    if (msg.type === "pause") {
      nowMs += PAUSE_POST_MS;
    } else if (msg.type === "interrupt") {
      nowMs += INTERRUPT_POST_MS;
    }
  });
  return {
    ctrl,
    ws,
    playbackNode,
    playbackCtx,
    gain: playbackCtx.gains[0]!.gain,
    vad: vadOpts!,
  };
}

function sendAgentFrame(ws: MockWebSocketInstance, turnId: number, seq: number): void {
  ws.onmessage?.({
    data: encodeAgentAudioFrame(
      {
        kind: AGENT_AUDIO_KIND,
        version: PROTOCOL_VERSION,
        turn_id: turnId,
        seq,
      },
      new Uint8Array(960),
    ).buffer.slice(0),
  } as MessageEvent<unknown>);
}

/** Starts reply turn 1 with one audio frame. */
function startReplyTurn(ws: MockWebSocketInstance, turnId = 1): void {
  sendServerJson(ws, { type: "audio_start", turn_id: turnId, seq: 0, kind: "reply" });
  sendAgentFrame(ws, turnId, 0);
}

function workletReply(node: MockWorkletNodeInstance, data: unknown): void {
  node.port.onmessage?.({ data } as MessageEvent<unknown>);
}

function statsMessage(turnId: number, playedSamples: number): unknown {
  return {
    type: "stats",
    turnId,
    bufferedSamples: 0,
    playedSamples,
    underruns: 0,
    overflows: 0,
    windowRmsDb: -18,
    maxWindowRmsDb: -18,
  };
}

/** Each JSON message that the fake WebSocket got, in sequence. */
function sentJson(ws: MockWebSocketInstance): Array<Record<string, unknown>> {
  return ws.sent
    .filter((item): item is string => typeof item === "string")
    .map((item) => JSON.parse(item) as Record<string, unknown>);
}

/** Each message to the playback worklet other than "push", in sequence. */
function controlPosts(node: MockWorkletNodeInstance): Array<Record<string, unknown>> {
  return node.port.postMessage.mock.calls
    .map((call) => call[0] as Record<string, unknown>)
    .filter((msg) => msg.type !== "push");
}

function postsOfType(node: MockWorkletNodeInstance, type: string): Array<Record<string, unknown>> {
  return node.port.postMessage.mock.calls
    .map((call) => call[0] as Record<string, unknown>)
    .filter((msg) => msg.type === type);
}

function sentOfType(ws: MockWebSocketInstance, type: string): Array<Record<string, unknown>> {
  return sentJson(ws).filter((msg) => msg.type === type);
}

const TWO_STAGE_800: BargeInConfig = { mode: "two-stage", commitLimitMs: 800 };

describe("VoiceCallController (two-stage barge-in)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    nowMs = 0;
    vi.spyOn(performance, "now").mockImplementation(() => nowMs);
    window.history.replaceState(null, "", "/");
  });

  afterEach(() => {
    window.history.replaceState(null, "", "/");
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("option off: each message and each time mark is equal to the one-stage barge-in of today", async () => {
    const cases: Array<{ readonly name: string; readonly search: string; readonly bargeIn?: BargeInConfig }> = [
      { name: "no option and no URL parameter", search: "" },
      { name: "option one-stage", search: "", bargeIn: { mode: "one-stage" } },
      { name: "URL bargein=two-stage with no limit", search: "?bargein=two-stage" },
      { name: "URL bargein=two-stage with a limit that is not valid", search: "?bargein=two-stage&bargein_commit_ms=0" },
    ];

    for (const c of cases) {
      window.history.replaceState(null, "", `/${c.search}`);
      expect(window.location.search, c.name).toBe(c.search);
      nowMs = 0;
      const { ctrl, ws, playbackNode, gain, vad } = await startReadyCall(c.bargeIn);
      startReplyTurn(ws);

      nowMs = ONSET_AT_MS;
      vad.onSpeechRealStart();

      // The local stop of today, directly at the onset: no timer advance before these assertions.
      expect(controlPosts(playbackNode), c.name).toEqual([
        { type: "flush", turnId: 1 },
        { type: "interrupt", turnId: 1 },
      ]);
      expect(postsOfType(playbackNode, "pause"), c.name).toEqual([]);
      expect(postsOfType(playbackNode, "resume"), c.name).toEqual([]);
      expect(gain.cancelScheduledValues.mock.calls, c.name).toEqual([[1.5]]);
      expect(gain.setValueAtTime.mock.calls, c.name).toEqual([[1, 1.5]]);
      expect(gain.linearRampToValueAtTime.mock.calls, c.name).toEqual([[0, 1.505]]);
      expect(sentJson(ws), c.name).toEqual([SESSION_START()]);

      workletReply(playbackNode, { type: "interrupted", turnId: 1, playedSamples: 2400 });

      expect(sentJson(ws), c.name).toEqual([
        SESSION_START(),
        { type: "interrupt", turn_id: 1, played_ms: 100, detect_to_stop_ms: 7 },
      ]);
      expect(ctrl.getSnapshot().telemetry.bargeInCount, c.name).toBe(1);
      expect(ctrl.getSnapshot().telemetry.lastDetectToStopMs, c.name).toBe(7);

      // A later speech end and the timers add no message.
      nowMs = ONSET_AT_MS + 300;
      vad.onSpeechEnd?.();
      vi.advanceTimersByTime(5000);
      expect(sentJson(ws), c.name).toEqual([
        SESSION_START(),
        { type: "interrupt", turn_id: 1, played_ms: 100, detect_to_stop_ms: 7 },
      ]);
      expect(sentJson(ws).filter((m) => m.type === "resume"), c.name).toEqual([]);
      expect(controlPosts(playbackNode), c.name).toEqual([
        { type: "flush", turnId: 1 },
        { type: "interrupt", turnId: 1 },
      ]);

      ctrl.unmount();
      vi.unstubAllGlobals();
    }
  });

  it("reads the option and the commit limit from the page URL (bargein=two-stage&bargein_commit_ms=800)", async () => {
    window.history.replaceState(null, "", "/?bargein=two-stage&bargein_commit_ms=800");
    const { ctrl, ws, playbackNode, vad } = await startReadyCall();
    startReplyTurn(ws);

    nowMs = ONSET_AT_MS;
    vad.onSpeechRealStart();
    expect(controlPosts(playbackNode)).toEqual([
      { type: "flush", turnId: 1 },
      { type: "pause", turnId: 1 },
    ]);

    vi.advanceTimersByTime(799);
    expect(postsOfType(playbackNode, "interrupt")).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(postsOfType(playbackNode, "interrupt")).toEqual([{ type: "interrupt", turnId: 1 }]);

    ctrl.unmount();
  });

  it("short sound: pauses at the onset, continues at the speech end and sends resume", async () => {
    const { ctrl, ws, playbackNode, gain, vad } = await startReadyCall(TWO_STAGE_800);
    startReplyTurn(ws);

    nowMs = ONSET_AT_MS;
    vad.onSpeechRealStart();
    const pausePostedAt = ONSET_AT_MS + PAUSE_POST_MS;
    expect(nowMs).toBe(pausePostedAt);
    expect(postsOfType(playbackNode, "pause")).toEqual([{ type: "pause", turnId: 1 }]);
    expect(gain.linearRampToValueAtTime.mock.calls).toEqual([[0, 1.505]]);
    expect(sentJson(ws)).toEqual([SESSION_START()]);

    workletReply(playbackNode, { type: "paused", turnId: 1, playedSamples: 2400 });

    nowMs = pausePostedAt + 400;
    vad.onSpeechEnd?.();

    expect(controlPosts(playbackNode)).toEqual([
      { type: "flush", turnId: 1 },
      { type: "pause", turnId: 1 },
      { type: "resume", turnId: 1 },
    ]);
    expect(postsOfType(playbackNode, "interrupt")).toEqual([]);
    const resumes = sentOfType(ws, "resume");
    expect(resumes).toEqual([{ type: "resume", turn_id: 1, played_ms: 100, paused_ms: 400 }]);
    expect(ResumeEventSchema.parse(resumes[0])).toEqual({
      type: "resume",
      turn_id: 1,
      played_ms: 100,
      paused_ms: 400,
    });
    expect(sentOfType(ws, "interrupt")).toEqual([]);
    expect(sentJson(ws)).toEqual([
      SESSION_START(),
      { type: "resume", turn_id: 1, played_ms: 100, paused_ms: 400 },
    ]);
    // The gain comes back in 5 ms.
    expect(gain.linearRampToValueAtTime.mock.calls).toEqual([
      [0, 1.505],
      [1, 1.505],
    ]);
    expect(ctrl.getSnapshot().telemetry.bargeInCount).toBe(0);

    const sentBefore = ws.sent.length;
    vi.advanceTimersByTime(2000);
    expect(ws.sent.length).toBe(sentBefore);
    expect(postsOfType(playbackNode, "interrupt")).toEqual([]);

    ctrl.unmount();
  });

  it("long speech: commits the interrupt at the commit limit with the times of the pause", async () => {
    const { ctrl, ws, playbackNode, vad } = await startReadyCall(TWO_STAGE_800);
    startReplyTurn(ws);

    nowMs = ONSET_AT_MS;
    vad.onSpeechRealStart();
    workletReply(playbackNode, { type: "paused", turnId: 1, playedSamples: 2400 });

    // The mocked clock at the commit is far from the pause, so detect_to_stop_ms shows the pause.
    nowMs = ONSET_AT_MS + 900;
    vi.advanceTimersByTime(799);
    expect(postsOfType(playbackNode, "interrupt")).toEqual([]);
    expect(sentOfType(ws, "interrupt")).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(postsOfType(playbackNode, "interrupt")).toEqual([{ type: "interrupt", turnId: 1 }]);
    expect(sentOfType(ws, "interrupt")).toEqual([]);

    workletReply(playbackNode, { type: "interrupted", turnId: 1, playedSamples: 2400 });
    expect(sentJson(ws)).toEqual([
      SESSION_START(),
      { type: "interrupt", turn_id: 1, played_ms: 100, detect_to_stop_ms: PAUSE_POST_MS },
    ]);
    expect(sentOfType(ws, "resume")).toEqual([]);
    expect(postsOfType(playbackNode, "resume")).toEqual([]);
    expect(ctrl.getSnapshot().telemetry.bargeInCount).toBe(1);
    expect(ctrl.getSnapshot().telemetry.lastDetectToStopMs).toBe(PAUSE_POST_MS);

    const sentBefore = ws.sent.length;
    nowMs = ONSET_AT_MS + 1500;
    vad.onSpeechEnd?.();
    vi.advanceTimersByTime(5000);
    expect(ws.sent.length).toBe(sentBefore);

    ctrl.unmount();
  });

  it("long speech: a speech end after the commit limit, before the timer, commits the interrupt", async () => {
    const { ctrl, ws, playbackNode, vad } = await startReadyCall(TWO_STAGE_800);
    startReplyTurn(ws);

    nowMs = ONSET_AT_MS;
    vad.onSpeechRealStart();
    nowMs = ONSET_AT_MS + 800;
    vad.onSpeechEnd?.();
    expect(postsOfType(playbackNode, "interrupt")).toEqual([{ type: "interrupt", turnId: 1 }]);

    // No "interrupted" reply: the 20 ms fallback uses the played samples of the last stats.
    vi.advanceTimersByTime(20);
    expect(sentJson(ws)).toEqual([
      SESSION_START(),
      { type: "interrupt", turn_id: 1, played_ms: 0, detect_to_stop_ms: PAUSE_POST_MS },
    ]);
    expect(sentOfType(ws, "resume")).toEqual([]);

    ctrl.unmount();
  });

  it("second onset in the pause posts no second pause and keeps the limit of the first onset", async () => {
    const { ctrl, ws, playbackNode, vad } = await startReadyCall(TWO_STAGE_800);
    startReplyTurn(ws);

    nowMs = ONSET_AT_MS;
    vad.onSpeechRealStart();
    workletReply(playbackNode, { type: "paused", turnId: 1, playedSamples: 2400 });

    vi.advanceTimersByTime(300);
    nowMs = ONSET_AT_MS + 300;
    vad.onSpeechRealStart();
    expect(postsOfType(playbackNode, "pause")).toEqual([{ type: "pause", turnId: 1 }]);

    vi.advanceTimersByTime(499);
    expect(postsOfType(playbackNode, "interrupt")).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(postsOfType(playbackNode, "interrupt")).toEqual([{ type: "interrupt", turnId: 1 }]);

    workletReply(playbackNode, { type: "interrupted", turnId: 1, playedSamples: 2400 });
    vi.advanceTimersByTime(2000);
    expect(sentOfType(ws, "interrupt")).toEqual([
      { type: "interrupt", turn_id: 1, played_ms: 100, detect_to_stop_ms: PAUSE_POST_MS },
    ]);
    expect(sentOfType(ws, "resume")).toEqual([]);
    expect(postsOfType(playbackNode, "pause")).toHaveLength(1);

    ctrl.unmount();
  });

  it("playback ends during the pause (the end of the playback in the pause): no playback_done in the pause, then resume and playback_done", async () => {
    const { ctrl, ws, playbackNode, vad } = await startReadyCall(TWO_STAGE_800);
    startReplyTurn(ws);

    nowMs = ONSET_AT_MS;
    vad.onSpeechRealStart();
    const pausePostedAt = nowMs;
    workletReply(playbackNode, { type: "paused", turnId: 1, playedSamples: 2400 });
    const sentAtPause = sentJson(ws).length;

    // The playback of the turn ended before the pause: the end of the audio and the stats come now.
    sendServerJson(ws, { type: "agent_audio_end", turn_id: 1, total_bytes: 4800 });
    workletReply(playbackNode, statsMessage(1, 2400));
    expect(2400).toBeGreaterThanOrEqual(4800 / 2);
    expect(sentOfType(ws, "playback_done")).toEqual([]);
    expect(sentJson(ws).length).toBe(sentAtPause);

    nowMs = pausePostedAt + 250;
    vad.onSpeechEnd?.();
    expect(sentJson(ws).slice(sentAtPause)).toEqual([
      { type: "resume", turn_id: 1, played_ms: 100, paused_ms: 250 },
      { type: "playback_done", turn_id: 1, played_ms: 100 },
    ]);

    vi.advanceTimersByTime(2000);
    workletReply(playbackNode, statsMessage(1, 2400));
    expect(sentOfType(ws, "playback_done")).toHaveLength(1);
    expect(sentOfType(ws, "interrupt")).toEqual([]);

    ctrl.unmount();
  });

  it("playback ends during the pause, then the pause commits: interrupt and no playback_done", async () => {
    const { ctrl, ws, playbackNode, vad } = await startReadyCall(TWO_STAGE_800);
    startReplyTurn(ws);

    nowMs = ONSET_AT_MS;
    vad.onSpeechRealStart();
    workletReply(playbackNode, { type: "paused", turnId: 1, playedSamples: 2400 });
    sendServerJson(ws, { type: "agent_audio_end", turn_id: 1, total_bytes: 4800 });
    workletReply(playbackNode, statsMessage(1, 2400));
    expect(sentOfType(ws, "playback_done")).toEqual([]);

    vi.advanceTimersByTime(800);
    workletReply(playbackNode, { type: "interrupted", turnId: 1, playedSamples: 2400 });
    workletReply(playbackNode, statsMessage(1, 2400));
    vi.advanceTimersByTime(2000);

    expect(sentJson(ws)).toEqual([
      SESSION_START(),
      { type: "interrupt", turn_id: 1, played_ms: 100, detect_to_stop_ms: PAUSE_POST_MS },
    ]);
    expect(sentOfType(ws, "playback_done")).toEqual([]);
    expect(sentOfType(ws, "resume")).toEqual([]);

    ctrl.unmount();
  });

  it("a pause_overflow message of the worklet commits the interrupt before the commit limit", async () => {
    const { ctrl, ws, playbackNode, vad } = await startReadyCall(TWO_STAGE_800);
    startReplyTurn(ws);

    nowMs = ONSET_AT_MS;
    vad.onSpeechRealStart();
    workletReply(playbackNode, { type: "paused", turnId: 1, playedSamples: 2400 });
    vi.advanceTimersByTime(200);
    expect(postsOfType(playbackNode, "interrupt")).toEqual([]);

    workletReply(playbackNode, { type: "pause_overflow", turnId: 1 });
    expect(postsOfType(playbackNode, "interrupt")).toEqual([{ type: "interrupt", turnId: 1 }]);
    workletReply(playbackNode, { type: "interrupted", turnId: 1, playedSamples: 2400 });
    expect(sentOfType(ws, "interrupt")).toEqual([
      { type: "interrupt", turn_id: 1, played_ms: 100, detect_to_stop_ms: PAUSE_POST_MS },
    ]);

    vi.advanceTimersByTime(5000);
    expect(sentOfType(ws, "interrupt")).toHaveLength(1);
    expect(postsOfType(playbackNode, "interrupt")).toHaveLength(1);
    expect(sentOfType(ws, "resume")).toEqual([]);

    ctrl.unmount();
  });

  it("endCall() in the pause clears the commit timer: no interrupt and no resume", async () => {
    const { ctrl, ws, playbackNode, vad } = await startReadyCall(TWO_STAGE_800);
    startReplyTurn(ws);

    nowMs = ONSET_AT_MS;
    vad.onSpeechRealStart();
    workletReply(playbackNode, { type: "paused", turnId: 1, playedSamples: 2400 });
    const postsAtEnd = playbackNode.port.postMessage.mock.calls.length;

    ctrl.endCall();
    nowMs = ONSET_AT_MS + 400;
    vad.onSpeechEnd?.();
    vi.advanceTimersByTime(5000);

    expect(sentOfType(ws, "interrupt")).toEqual([]);
    expect(sentOfType(ws, "resume")).toEqual([]);
    const postsAfterEnd = playbackNode.port.postMessage.mock.calls
      .slice(postsAtEnd)
      .map((call) => (call[0] as { type?: string }).type);
    expect(postsAfterEnd).not.toContain("interrupt");
    expect(postsAfterEnd).not.toContain("resume");
    expect(ctrl.getSnapshot().telemetry.bargeInCount).toBe(0);

    ctrl.unmount();
  });

  it("a socket close or an unmount in the pause clears the commit timer", async () => {
    {
      const { ctrl, ws, playbackNode, vad } = await startReadyCall(TWO_STAGE_800);
      startReplyTurn(ws);
      nowMs = ONSET_AT_MS;
      vad.onSpeechRealStart();
      ws.close(1006, "drop");
      vi.advanceTimersByTime(5000);
      expect(postsOfType(playbackNode, "interrupt")).toEqual([]);
      expect(postsOfType(playbackNode, "resume")).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      ctrl.unmount();
      vi.unstubAllGlobals();
    }
    {
      const { ctrl, ws, playbackNode, vad } = await startReadyCall(TWO_STAGE_800);
      startReplyTurn(ws);
      nowMs = ONSET_AT_MS;
      vad.onSpeechRealStart();
      ctrl.unmount();
      vi.advanceTimersByTime(5000);
      expect(postsOfType(playbackNode, "interrupt")).toEqual([]);
      expect(postsOfType(playbackNode, "resume")).toEqual([]);
      expect(sentOfType(ws, "interrupt")).toEqual([]);
      expect(sentOfType(ws, "resume")).toEqual([]);
    }
  });

  it("audio frames of the paused turn go to the worklet as push, and the gain stays 0 until the continue", async () => {
    const { ctrl, ws, playbackNode, playbackCtx, gain, vad } = await startReadyCall(TWO_STAGE_800);
    startReplyTurn(ws);

    nowMs = ONSET_AT_MS;
    vad.onSpeechRealStart();
    expect(gain.value).toBe(0);
    const pushesAtPause = postsOfType(playbackNode, "push").length;

    playbackCtx.currentTime = 2.0;
    sendServerJson(ws, { type: "audio_start", turn_id: 1, seq: 1, kind: "reply" });
    sendAgentFrame(ws, 1, 1);
    sendAgentFrame(ws, 1, 2);

    const pushes = postsOfType(playbackNode, "push").slice(pushesAtPause);
    expect(pushes).toHaveLength(2);
    expect(pushes.map((m) => m.type)).toEqual(["push", "push"]);
    expect(pushes.map((m) => m.turnId)).toEqual([1, 1]);
    expect(gain.linearRampToValueAtTime.mock.calls).toEqual([[0, 1.505]]);
    expect(gain.value).toBe(0);

    nowMs = ONSET_AT_MS + 300;
    vad.onSpeechEnd?.();
    expect(gain.cancelScheduledValues.mock.calls).toEqual([[1.5], [2.0]]);
    expect(gain.linearRampToValueAtTime.mock.calls).toEqual([
      [0, 1.505],
      [1, 2.005],
    ]);
    expect(gain.value).toBe(1);
    expect(sentOfType(ws, "resume")).toHaveLength(1);

    ctrl.unmount();
  });

  it("audio of a different turn in the pause ends the pause with no message for the paused turn", async () => {
    const { ctrl, ws, playbackNode, playbackCtx, gain, vad } = await startReadyCall(TWO_STAGE_800);
    startReplyTurn(ws);

    nowMs = ONSET_AT_MS;
    vad.onSpeechRealStart();

    playbackCtx.currentTime = 2.0;
    sendServerJson(ws, { type: "audio_start", turn_id: 2, seq: 0, kind: "reply" });
    // The gain comes back with the audio of the new turn.
    expect(gain.linearRampToValueAtTime.mock.calls).toEqual([
      [0, 1.505],
      [1, 2.005],
    ]);

    nowMs = ONSET_AT_MS + 300;
    vad.onSpeechEnd?.();
    vi.advanceTimersByTime(5000);
    expect(sentJson(ws)).toEqual([SESSION_START()]);
    expect(postsOfType(playbackNode, "interrupt")).toEqual([]);
    expect(postsOfType(playbackNode, "resume")).toEqual([]);

    ctrl.unmount();
  });
});
