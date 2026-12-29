/**
 * Replays a call through the real VoiceCallController, with no browser, no network and no API key.
 *
 * The input is the mic audio and the audio that the playback worklet played, on one clock. The
 * replay gives them to the controller in blocks of 20 ms, as the 2 worklets do. A client VAD gives
 * the speech starts. The result has each frame that the controller sent and each stop of the agent.
 *
 * The replay is open: a stop of the agent does not change the audio that follows. Thus only the
 * first stop of a reply counts, as in a call.
 *
 * `apps/web/e2e/echo-replay.ts` uses it for a call record. A test uses it with synthetic audio.
 */
import {
  AGENT_AUDIO_KIND,
  PROTOCOL_VERSION,
  encodeAgentAudioFrame,
} from "@amadeus/protocol";
import { ECHO_SAMPLE_RATE } from "../../audio/echo-reference.js";
import type { CreateMicVadDetectorOptions } from "../../audio/vad-detector.js";
import { VoiceCallController, type CallTelemetry } from "../controller.js";
import { readEchoDelay, saveEchoDelay } from "../echo-memory.js";

export const REPLAY_FRAME_MS = 20;
const MIC_FRAME_SAMPLES = 320;
const VAD_FRAME_SAMPLES = 512;
const PLAYED_FRAME_SAMPLES = (ECHO_SAMPLE_RATE * REPLAY_FRAME_MS) / 1000;
const SESSION_ID = "11111111-1111-4111-8111-111111111111";

/** One reply of the agent on the clock of the mic audio. */
export interface ReplayReply {
  readonly turnId: number;
  readonly startMs: number;
  /** After this time, the reply is done and a speech start cannot stop it. */
  readonly endMs: number;
}

export type ReplayVadEvent = "speech_start" | "speech_real_start" | "misfire" | "speech_end";

/** A client VAD: gives the events of one frame of 512 samples at 16 kHz. */
export type ReplayVad = (frame: Float32Array) => Promise<readonly ReplayVadEvent[]>;

export interface ReplayInput {
  /** The mic audio at 16 kHz. */
  readonly mic: Int16Array;
  /** The played audio at ECHO_SAMPLE_RATE. */
  readonly played: Float32Array;
  readonly replies: readonly ReplayReply[];
  readonly vad: ReplayVad;
  /** At this time the browser gives a devicechange event. */
  readonly deviceChangeAtMs?: number;
  /** The echo delay of an earlier call in the local storage. With no value, the storage is empty. */
  readonly storedEchoDelayMs?: number | null;
  /** The browser gives no local storage. */
  readonly hasNoStorage?: boolean;
}

export interface ReplayResult {
  /** The mic audio that the controller sent, in the sequence of its frames. */
  readonly sent: Int16Array;
  /** For each sent frame: the time from its capture to its send. */
  readonly holdMs: readonly number[];
  readonly stops: ReadonlyArray<{ readonly turnId: number; readonly atMs: number }>;
  /** The time of each frame in the controller (ms of this computer). */
  readonly frameCostMs: readonly number[];
  readonly telemetry: CallTelemetry;
  /** The echo delay in the local storage at the end of the call, or null. */
  readonly storedEchoDelayMs: number | null;
}

interface FakePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage(message: unknown): void;
}

/** Replaces the browser parts that the controller uses. Gives the parts and a restore function. */
function installBrowser(
  onPlaybackMessage: (message: { type: string; turnId?: number }) => void,
  hasNoStorage: boolean,
) {
  const ports = new Map<string, FakePort>();
  const sockets: FakeSocket[] = [];
  const connectable = () => ({ connect() {}, disconnect() {} });
  const devices = new EventTarget();
  const stored = new Map<string, string>();

  class FakeAudioContext {
    readonly sampleRate = 48000;
    readonly currentTime = 0;
    readonly state = "running";
    readonly destination = {};
    readonly audioWorklet = { addModule: async () => {} };
    createMediaStreamSource = connectable;
    createGain = () => ({ ...connectable(), gain: { value: 1 } });
    resume = async () => {};
    close = async () => {};
  }
  class FakeWorkletNode {
    readonly port: FakePort;
    connect = () => {};
    disconnect = () => {};
    constructor(_ctx: unknown, name: string) {
      this.port = {
        onmessage: null,
        postMessage: (message) => {
          if (name === "playback-processor") {
            onPlaybackMessage(message as { type: string; turnId?: number });
          }
        },
      };
      ports.set(name, this.port);
    }
  }
  class FakeSocket {
    static readonly OPEN = 1;
    static readonly CLOSED = 3;
    readyState = 1;
    readonly bufferedAmount = 0;
    readonly frames: Uint8Array[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
    constructor() {
      sockets.push(this);
    }
    send(data: unknown): void {
      if (typeof data !== "string") {
        this.frames.push(new Uint8Array(data as Uint8Array));
      }
    }
    close(): void {
      this.readyState = 3;
    }
  }

  const replaced: Record<string, unknown> = {
    AudioContext: FakeAudioContext,
    AudioWorkletNode: FakeWorkletNode,
    WebSocket: FakeSocket,
    fetch: async () => ({ ok: true, status: 201, json: async () => ({ session_id: SESSION_ID }) }),
    navigator: {
      mediaDevices: {
        getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }),
        enumerateDevices: async () => [],
        addEventListener: devices.addEventListener.bind(devices),
        removeEventListener: devices.removeEventListener.bind(devices),
      },
    },
    window: { location: { protocol: "http:", host: "replay", search: "" } },
    localStorage: hasNoStorage
      ? undefined
      : {
          getItem: (key: string) => stored.get(key) ?? null,
          setItem: (key: string, value: string) => stored.set(key, value),
          removeItem: (key: string) => stored.delete(key),
        },
  };
  const before = Object.keys(replaced).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  for (const [key, value] of Object.entries(replaced)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  return {
    port: (name: string) => ports.get(name)!,
    socket: () => sockets[0]!,
    changeDevice: () => devices.dispatchEvent(new Event("devicechange")),
    restore: () => {
      for (const [key, descriptor] of before) {
        if (descriptor === undefined) {
          delete (globalThis as Record<string, unknown>)[key];
        } else {
          Object.defineProperty(globalThis, key, descriptor);
        }
      }
    },
  };
}

export async function replayCall(input: ReplayInput): Promise<ReplayResult> {
  const stops: Array<{ turnId: number; atMs: number }> = [];
  const interrupted: number[] = [];
  let nowMs = 0;
  const browser = installBrowser((message) => {
    if (message.type === "interrupt") {
      stops.push({ turnId: message.turnId!, atMs: nowMs });
      interrupted.push(message.turnId!);
    }
  }, input.hasNoStorage === true);
  if (typeof input.storedEchoDelayMs === "number") {
    saveEchoDelay(input.storedEchoDelayMs, Date.now());
  }
  let vadCallbacks: CreateMicVadDetectorOptions | null = null;
  const ctrl = new VoiceCallController({
    mode: "agent",
    bargeIn: { mode: "one-stage" },
    createVadDetector: async (options) => {
      vadCallbacks = options;
      return { start: async () => {}, destroy: async () => {} };
    },
  });
  try {
    await ctrl.startCall();
    const socket = browser.socket();
    const playback = browser.port("playback-processor");
    const capture = browser.port("capture-processor");
    const post = (port: FakePort, data: unknown) =>
      port.onmessage?.({ data } as MessageEvent<unknown>);
    const server = (payload: unknown) =>
      socket.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent<unknown>);
    const stats = (turnId: number, playedSamples: number) =>
      post(playback, {
        type: "stats",
        turnId,
        bufferedSamples: 0,
        playedSamples,
        underruns: 0,
        overflows: 0,
        windowRmsDb: -160,
        maxWindowRmsDb: -160,
      });
    socket.onopen?.();
    server({
      type: "session_ready",
      session_id: SESSION_ID,
      protocol_version: PROTOCOL_VERSION,
      timezone: "UTC",
    });

    const frames = Math.floor(input.mic.length / MIC_FRAME_SAMPLES);
    const holdMs: number[] = [];
    const frameCostMs: number[] = [];
    const vadBuffer = new Float32Array(VAD_FRAME_SAMPLES);
    let vadFill = 0;
    const starts = [...input.replies].sort((a, b) => a.startMs - b.startMs);
    let open: ReplayReply | null = null;

    for (let f = 0; f < frames; f += 1) {
      const startMs = f * REPLAY_FRAME_MS;
      nowMs = startMs + REPLAY_FRAME_MS;
      if (startMs === input.deviceChangeAtMs) {
        browser.changeDevice();
      }
      for (const turnId of interrupted.splice(0)) {
        post(playback, { type: "interrupted", turnId, playedSamples: 0 });
      }
      if (open !== null && startMs >= open.endMs) {
        server({ type: "agent_audio_end", turn_id: open.turnId, total_bytes: 960 });
        stats(open.turnId, Math.max(480, Math.round((open.endMs - open.startMs) * 24)));
        open = null;
      }
      if (starts[0] !== undefined && startMs >= starts[0].startMs) {
        open = starts.shift()!;
        server({ type: "audio_start", turn_id: open.turnId, seq: 0, kind: "reply" });
        const frame = encodeAgentAudioFrame(
          { kind: AGENT_AUDIO_KIND, version: PROTOCOL_VERSION, turn_id: open.turnId, seq: 0 },
          new Uint8Array(960),
        );
        socket.onmessage?.({ data: frame.buffer.slice(0) } as MessageEvent<unknown>);
      }

      const played = new Float32Array(PLAYED_FRAME_SAMPLES);
      played.set(
        input.played.subarray(f * PLAYED_FRAME_SAMPLES, (f + 1) * PLAYED_FRAME_SAMPLES),
      );
      post(playback, { type: "played_audio", samples: played });

      const pcm = input.mic.slice(f * MIC_FRAME_SAMPLES, (f + 1) * MIC_FRAME_SAMPLES);
      const sentBefore = socket.frames.length;
      const costFrom = performance.now();
      post(capture, { type: "frame", seq: f, pcm16Le: new Uint8Array(pcm.buffer) });
      frameCostMs.push(performance.now() - costFrom);
      for (let s = sentBefore; s < socket.frames.length; s += 1) {
        holdMs.push((f - s) * REPLAY_FRAME_MS);
      }

      for (const sample of pcm) {
        vadBuffer[vadFill] = sample / 32768;
        vadFill += 1;
        if (vadFill === VAD_FRAME_SAMPLES) {
          vadFill = 0;
          for (const event of await input.vad(vadBuffer.slice())) {
            if (event === "speech_start") {
              vadCallbacks!.onSpeechStart();
            } else if (event === "speech_real_start") {
              vadCallbacks!.onSpeechRealStart();
            } else if (event === "misfire") {
              vadCallbacks!.onVADMisfire();
            } else {
              vadCallbacks!.onSpeechEnd?.();
            }
          }
        }
      }
    }

    const sent = new Int16Array(socket.frames.length * MIC_FRAME_SAMPLES);
    socket.frames.forEach((frame, i) => {
      sent.set(new Int16Array(frame.slice().buffer), i * MIC_FRAME_SAMPLES);
    });
    ctrl.unmount();
    return {
      sent,
      holdMs,
      stops,
      frameCostMs,
      telemetry: ctrl.getSnapshot().telemetry,
      storedEchoDelayMs: readEchoDelay(Date.now()),
    };
  } finally {
    ctrl.unmount();
    browser.restore();
  }
}
