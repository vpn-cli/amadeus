import {
  AGENT_AUDIO_KIND,
  MIC_FRAME_BYTES,
  PROTOCOL_VERSION,
  encodeAgentAudioFrame,
} from "@amadeus/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceCallController } from "./controller.js";

// Locked test of the verifier (run 20261225-0801-wfall, subtask S2).
// It has its own small harness, so that it does not depend on controller.test.ts.

vi.mock("@ricky0123/vad-web", () => ({
  MicVAD: {
    new: vi.fn(async () => ({
      start: vi.fn(async () => {}),
      destroy: vi.fn(async () => {}),
    })),
  },
}));

interface FakePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage: ReturnType<typeof vi.fn>;
}

interface FakeNode {
  name: string;
  port: FakePort;
}

interface FakeContext {
  outputLatency?: number;
}

interface FakeSocket {
  url: string;
  readyState: number;
  sent: Array<string | Uint8Array>;
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent<unknown>) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
}

interface Harness {
  contexts: FakeContext[];
  nodes: FakeNode[];
  sockets: FakeSocket[];
}

function installFakes(): Harness {
  const contexts: FakeContext[] = [];
  const nodes: FakeNode[] = [];
  const sockets: FakeSocket[] = [];

  class AudioContextFake {
    sampleRate: number;
    currentTime = 1.5;
    state: AudioContextState = "suspended";
    outputLatency?: number;
    baseLatency?: number;
    destination = {};
    audioWorklet = { addModule: vi.fn().mockResolvedValue(undefined) };
    createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
    createGain = vi.fn(() => {
      const gain = {
        value: 1,
        cancelScheduledValues: vi.fn(),
        setValueAtTime: vi.fn((val: number) => {
          gain.value = val;
        }),
        linearRampToValueAtTime: vi.fn((val: number) => {
          gain.value = val;
        }),
      };
      return { gain, connect: vi.fn(), disconnect: vi.fn() };
    });
    resume = vi.fn(async () => {
      this.state = "running";
    });
    close = vi.fn(async () => {
      this.state = "closed";
    });

    constructor(opts?: AudioContextOptions) {
      this.sampleRate = opts?.sampleRate ?? 48000;
      contexts.push(this);
    }
  }

  class AudioWorkletNodeFake {
    name: string;
    port: FakePort = { onmessage: null, postMessage: vi.fn() };
    connect = vi.fn();
    disconnect = vi.fn();

    constructor(_ctx: unknown, name: string) {
      this.name = name;
      nodes.push(this);
    }
  }

  class SocketFake {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    url: string;
    binaryType: BinaryType = "blob";
    readyState = SocketFake.CONNECTING;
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
      this.readyState = SocketFake.CLOSED;
      this.onclose?.({ code, reason } as CloseEvent);
    });

    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }
  }

  vi.stubGlobal("AudioContext", AudioContextFake);
  vi.stubGlobal("AudioWorkletNode", AudioWorkletNodeFake);
  vi.stubGlobal("WebSocket", SocketFake);
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({ session_id: "11111111-1111-4111-8111-111111111111" }),
    }),
  );
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] }),
    },
  });

  return { contexts, nodes, sockets };
}

function sendJson(ws: FakeSocket, payload: unknown): void {
  ws.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent<unknown>);
}

function makeReady(ws: FakeSocket): void {
  ws.readyState = 1;
  ws.onopen?.(new Event("open"));
  sendJson(ws, {
    type: "session_ready",
    session_id: "11111111-1111-4111-8111-111111111111",
    protocol_version: PROTOCOL_VERSION,
    timezone: "UTC",
  });
  sendJson(ws, { type: "state", state: "LISTENING" });
}

function metrics(turnId: number, totalMs: number | null): Record<string, unknown> {
  return {
    type: "turn_metrics",
    turn_id: turnId,
    t0_seq: 10 * turnId,
    vad_end_ms: 576,
    stt_final_ms: 80.5,
    llm_first_token_ms: 150,
    first_sentence_ms: 0,
    tool_ms: null,
    first_sentence_start_ms: null,
    tool_start_ms: null,
    ack_audio_ms: null,
    tts_first_audio_ms: 90,
    total_ms: totalMs,
    total_client_ms: null,
    client_latency_source: null,
    detect_to_stop_ms: null,
    llm_provider: "fake:locked",
    outcome: "ok",
    interrupted: false,
  };
}

describe("VoiceCallController (locked: turn metrics for the waterfall)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("starts with an empty list and keeps each event in arrival sequence", async () => {
    const h = installFakes();
    const ctrl = new VoiceCallController();
    expect(ctrl.getSnapshot().turnMetrics).toEqual([]);
    await ctrl.startCall();
    const ws = h.sockets[0]!;
    makeReady(ws);
    expect(ctrl.getSnapshot().turnMetrics).toEqual([]);

    const first = metrics(1, 1000);
    const second = { ...metrics(2, null), outcome: "failed", llm_provider: null };
    sendJson(ws, first);
    sendJson(ws, second);

    const list = ctrl.getSnapshot().turnMetrics;
    expect(list).toEqual([first, second]);
    expect(Object.keys(list[0]!).sort()).toEqual(Object.keys(first).sort());
    expect(Object.keys(list[0]!)).toHaveLength(19);
    expect(ctrl.getSnapshot().turnLatencies.map((e) => e.turnId)).toEqual([1, 2]);
    ctrl.unmount();
  });

  it("replaces the event of a turn that sends turn_metrics again, at the same index", async () => {
    const h = installFakes();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    const ws = h.sockets[0]!;
    makeReady(ws);

    sendJson(ws, metrics(1, 1000));
    sendJson(ws, metrics(2, 1200));
    const again = metrics(1, 1500);
    sendJson(ws, again);

    const list = ctrl.getSnapshot().turnMetrics;
    expect(list).toHaveLength(2);
    expect(list[0]).toEqual(again);
    expect(list[1]).toEqual(metrics(2, 1200));
    ctrl.unmount();
  });

  it("keeps total_client_ms and client_latency_source as the server sent them", async () => {
    const h = installFakes();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    const ws = h.sockets[0]!;
    const capture = h.nodes.find((n) => n.name === "capture-processor")!;
    h.contexts[1]!.outputLatency = 0.025;

    makeReady(ws);
    vi.setSystemTime(1000);
    capture.port.onmessage?.({
      data: { type: "frame", seq: 1, pcm16Le: new Uint8Array(MIC_FRAME_BYTES) },
    } as MessageEvent<unknown>);
    vi.advanceTimersByTime(20);
    capture.port.onmessage?.({
      data: { type: "frame", seq: 2, pcm16Le: new Uint8Array(MIC_FRAME_BYTES) },
    } as MessageEvent<unknown>);
    vi.advanceTimersByTime(300);
    sendJson(ws, { type: "audio_start", turn_id: 1, kind: "reply", seq: 0 });
    const frame = encodeAgentAudioFrame(
      { kind: AGENT_AUDIO_KIND, version: PROTOCOL_VERSION, turn_id: 1, seq: 0 },
      new Uint8Array(960),
    );
    ws.onmessage?.({ data: frame.buffer.slice(0) } as MessageEvent<unknown>);

    const sent = { ...metrics(1, 300), t0_seq: 0 };
    sendJson(ws, sent);

    const latency = ctrl.getSnapshot().turnLatencies[0]!;
    expect(typeof latency.totalClientMs).toBe("number");
    const stored = ctrl.getSnapshot().turnMetrics[0]!;
    expect(stored.total_client_ms).toBeNull();
    expect(stored.client_latency_source).toBeNull();
    expect(stored).toEqual(sent);
    ctrl.unmount();
  });

  it("clears the turn metrics when a new call starts", async () => {
    const h = installFakes();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    makeReady(h.sockets[0]!);
    sendJson(h.sockets[0]!, metrics(1, 1000));
    sendJson(h.sockets[0]!, metrics(2, 1100));
    expect(ctrl.getSnapshot().turnMetrics).toHaveLength(2);

    ctrl.endCall();
    vi.advanceTimersByTime(300);
    await ctrl.startCall();
    expect(h.sockets).toHaveLength(2);
    expect(ctrl.getSnapshot().turnMetrics).toEqual([]);

    makeReady(h.sockets[1]!);
    const next = metrics(1, 800);
    sendJson(h.sockets[1]!, next);
    expect(ctrl.getSnapshot().turnMetrics).toEqual([next]);
    ctrl.unmount();
  });

  it("ignores a turn_metrics event that fails the schema", async () => {
    const h = installFakes();
    const ctrl = new VoiceCallController();
    await ctrl.startCall();
    const ws = h.sockets[0]!;
    makeReady(ws);

    sendJson(ws, { ...metrics(1, 1000), vad_end_ms: -1 });
    expect(ctrl.getSnapshot().turnMetrics).toEqual([]);
    expect(ctrl.getSnapshot().turnLatencies).toEqual([]);

    sendJson(ws, metrics(1, 1000));
    expect(ctrl.getSnapshot().turnMetrics).toEqual([metrics(1, 1000)]);
    ctrl.unmount();
  });
});
