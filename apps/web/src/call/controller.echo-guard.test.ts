import {
  AGENT_AUDIO_KIND,
  PROTOCOL_VERSION,
  encodeAgentAudioFrame,
} from "@amadeus/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CreateMicVadDetectorOptions } from "../audio/vad-detector.js";
import type { BargeInConfig } from "./barge-in.js";
import { VoiceCallController } from "./controller.js";

// The echo guard in the call controller: an echo of the agent does not stop the agent, and the
// caller still can. The audio is synthetic noise. No network, no API key.

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const FRAME_SAMPLES = 320; // 20 ms at 16 kHz
const PLAYED_BLOCK = 80; // 20 ms at 4 kHz
const DELAY_BLOCKS = 35; // 700 ms

interface FakePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage: ReturnType<typeof vi.fn>;
}

interface FakeSocket {
  readyState: number;
  sent: unknown[];
  onopen: (() => void) | null;
  onmessage: ((ev: MessageEvent<unknown>) => void) | null;
}

function setupMocks(): { nodes: Array<{ name: string; port: FakePort }>; sockets: FakeSocket[] } {
  const nodes: Array<{ name: string; port: FakePort }> = [];
  const sockets: FakeSocket[] = [];
  const connectable = () => ({ connect: vi.fn(), disconnect: vi.fn() });
  vi.stubGlobal(
    "AudioContext",
    class {
      readonly sampleRate = 48000;
      readonly currentTime = 0;
      state = "running";
      readonly destination = {};
      readonly audioWorklet = { addModule: vi.fn(async () => {}) };
      readonly createMediaStreamSource = vi.fn(connectable);
      readonly createGain = vi.fn(() => ({ ...connectable(), gain: { value: 1 } }));
      readonly resume = vi.fn(async () => {});
      readonly close = vi.fn(async () => {});
    },
  );
  vi.stubGlobal(
    "AudioWorkletNode",
    class {
      readonly port: FakePort = { onmessage: null, postMessage: vi.fn() };
      readonly connect = vi.fn();
      readonly disconnect = vi.fn();
      constructor(_ctx: unknown, readonly name: string) {
        nodes.push(this);
      }
    },
  );
  vi.stubGlobal(
    "WebSocket",
    class {
      static readonly OPEN = 1;
      static readonly CLOSED = 3;
      readyState = 0;
      readonly bufferedAmount = 0;
      readonly sent: unknown[] = [];
      onopen = null;
      onmessage = null;
      constructor() {
        sockets.push(this);
      }
      send(data: unknown): void {
        this.sent.push(data);
      }
      close(): void {
        this.readyState = 3;
      }
    },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, status: 201, json: async () => ({ session_id: SESSION_ID }) })),
  );
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })),
      enumerateDevices: vi.fn(async () => [
        { kind: "audiooutput", deviceId: "default", label: "Speakers (Room box) (Bluetooth)" },
      ]),
    },
  });
  return { nodes, sockets };
}

/** Noise with a new value for each 4 kHz sample (seeded, from -0.3 to 0.3). */
function noise(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 48271) % 2147483647;
    return 0.3 * (state / 1073741823 - 1);
  };
}

class Call {
  readonly #played: number[][] = [];
  #blocks = 0;
  readonly #agentNoise = noise(11);
  readonly #callerNoise = noise(97);

  constructor(
    readonly ctrl: VoiceCallController,
    readonly ws: FakeSocket,
    readonly vad: CreateMicVadDetectorOptions,
    readonly playback: FakePort,
    readonly capture: FakePort,
  ) {}

  server(payload: unknown): void {
    this.ws.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent<unknown>);
  }

  startReply(turnId: number): void {
    this.server({ type: "audio_start", turn_id: turnId, seq: 0, kind: "reply" });
    const frame = encodeAgentAudioFrame(
      { kind: AGENT_AUDIO_KIND, version: PROTOCOL_VERSION, turn_id: turnId, seq: 0 },
      new Uint8Array(960),
    );
    this.ws.onmessage?.({ data: frame.buffer.slice(0) } as MessageEvent<unknown>);
  }

  /** `count` blocks of 20 ms: the agent plays, and the mic gets its echo or the caller. */
  run(count: number, mic: "echo" | "caller" | "silence", agentPlays = true): void {
    for (let b = 0; b < count; b += 1) {
      const block = Array.from({ length: PLAYED_BLOCK }, () =>
        agentPlays ? this.#agentNoise() : 0,
      );
      this.#played.push(block);
      this.playback.onmessage?.({
        data: { type: "played_audio", samples: Float32Array.from(block) },
      } as MessageEvent<unknown>);
      const echo = this.#played[this.#blocks - DELAY_BLOCKS];
      this.#blocks += 1;
      const pcm = new Int16Array(FRAME_SAMPLES);
      for (let i = 0; i < PLAYED_BLOCK; i += 1) {
        const value =
          mic === "echo" ? 0.4 * (echo?.[i] ?? 0) : mic === "caller" ? this.#callerNoise() : 0;
        pcm.fill(Math.round(value * 32767), i * 4, i * 4 + 4);
      }
      this.capture.onmessage?.({
        data: { type: "frame", seq: this.#blocks - 1, pcm16Le: new Uint8Array(pcm.buffer) },
      } as MessageEvent<unknown>);
    }
  }

  interrupts(): Array<Record<string, unknown>> {
    vi.advanceTimersByTime(25);
    return this.ws.sent
      .filter((item): item is string => typeof item === "string")
      .map((item) => JSON.parse(item) as Record<string, unknown>)
      .filter((msg) => msg.type === "interrupt");
  }

  posts(type: string): number {
    return this.playback.postMessage.mock.calls.filter(
      (call) => (call[0] as { type: string }).type === type,
    ).length;
  }
}

async function startCall(bargeIn: BargeInConfig = { mode: "one-stage" }): Promise<Call> {
  const mocks = setupMocks();
  let vad: CreateMicVadDetectorOptions | null = null;
  const ctrl = new VoiceCallController({
    mode: "agent",
    bargeIn,
    createVadDetector: async (options) => {
      vad = options;
      return { start: async () => {}, destroy: async () => {} };
    },
  });
  await ctrl.startCall();
  const ws = mocks.sockets[0]!;
  ws.readyState = 1;
  ws.onopen?.();
  const port = (name: string) => mocks.nodes.find((n) => n.name === name)!.port;
  const call = new Call(ctrl, ws, vad!, port("playback-processor"), port("capture-processor"));
  call.server({
    type: "session_ready",
    session_id: SESSION_ID,
    protocol_version: PROTOCOL_VERSION,
    timezone: "UTC",
  });
  return call;
}

describe("VoiceCallController echo guard", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("does not stop the agent for its own echo and counts the echo with its delay", async () => {
    const call = await startCall();
    call.startReply(1);
    call.run(60, "echo");
    call.vad.onSpeechRealStart();
    call.run(40, "echo");
    call.vad.onSpeechEnd?.();

    expect(call.interrupts()).toEqual([]);
    expect(call.posts("interrupt")).toBe(0);
    expect(call.ctrl.getSnapshot().telemetry).toMatchObject({
      bargeInCount: 0,
      echoOnsetCount: 1,
      lastEchoDelayMs: 700,
      outputDeviceType: "bluetooth",
    });
    expect(JSON.stringify(call.ctrl.getSnapshot())).not.toContain("Room box");
  });

  it("stops the agent at once for a caller, also with an echo earlier in the reply", async () => {
    const call = await startCall();
    call.startReply(1);
    call.run(60, "echo");
    call.vad.onSpeechRealStart();
    call.vad.onSpeechEnd?.();
    call.run(15, "caller");
    call.vad.onSpeechRealStart();

    expect(call.posts("interrupt")).toBe(1);
    expect(call.interrupts()).toHaveLength(1);
    expect(call.ctrl.getSnapshot().telemetry).toMatchObject({ bargeInCount: 1, echoOnsetCount: 1 });
  });

  it("stops the agent when the caller starts to speak in the same speech as the echo", async () => {
    const call = await startCall();
    call.startReply(1);
    call.run(60, "echo");
    call.vad.onSpeechRealStart();
    call.run(10, "echo");
    expect(call.posts("interrupt")).toBe(0);
    call.run(25, "caller");

    expect(call.posts("interrupt")).toBe(1);
    expect(call.interrupts()).toHaveLength(1);
  });

  it("stops the next reply when the speech that started as an echo goes on into it", async () => {
    const call = await startCall();
    call.startReply(1);
    call.run(60, "echo");
    call.vad.onSpeechRealStart();
    call.startReply(3);
    call.run(10, "echo");
    expect(call.posts("interrupt")).toBe(0);
    call.run(25, "caller");
    expect(call.interrupts()).toMatchObject([{ turn_id: 3 }]);
  });

  it("does not examine the sound after the end of the speech", async () => {
    for (const end of ["speech end", "misfire"]) {
      const call = await startCall();
      call.startReply(1);
      call.run(60, "echo");
      call.vad.onSpeechRealStart();
      if (end === "speech end") {
        call.vad.onSpeechEnd?.();
      } else {
        call.vad.onVADMisfire();
      }
      call.run(40, "caller");
      expect(call.posts("interrupt"), end).toBe(0);
    }
  });

  it("does not pause the playback for an echo in the two-stage barge-in", async () => {
    const call = await startCall({ mode: "two-stage", commitLimitMs: 400 });
    call.startReply(1);
    call.run(60, "echo");
    call.vad.onSpeechRealStart();
    expect(call.posts("pause")).toBe(0);
    call.run(25, "caller");
    expect(call.posts("pause")).toBe(1);
  });
});
