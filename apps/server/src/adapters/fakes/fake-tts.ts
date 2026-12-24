import {
  AdapterError,
  type AdapterScheduler,
  type TtsAdapter,
  type TtsAudioChunk,
  type TtsCapabilities,
  type TtsSession,
  type TtsSessionConfig,
  type TtsTurn,
} from "../types.js";
import { AsyncEventQueue } from "./async-queue.js";

export interface ScriptedTtsTurn {
  readonly durationMs?: number;
  readonly firstAudioLatencyMs?: number;
  readonly chunkBytes?: number;
  readonly trailingOddByte?: boolean;
  readonly omitFlushed?: boolean;
  readonly error?: AdapterError;
  readonly throwSync?: boolean;
  /**
   * Usage reports of the TtsTurn, in characters. Absent or empty: one
   * `flushed` chunk with no `usage`. With n values, the fake sends n `flushed`
   * chunks after the audio chunks, each with the next value in `usage.chars`.
   * `omitFlushed` gives no flushed chunk. Only a test sets this option.
   */
  readonly usageChars?: readonly number[];
}

export interface FakeTtsOptions {
  readonly scheduler: AdapterScheduler;
  readonly turns?: readonly ScriptedTtsTurn[];
  readonly openErrors?: readonly (AdapterError | null)[];
  readonly defaultDurationMs?: number;
  readonly defaultFirstAudioLatencyMs?: number;
  readonly defaultChunkBytes?: number;
}

const SAMPLE_RATE = 24_000;
const BYTES_PER_MS = 48;
const DEFAULT_CHUNK_BYTES = 1001; // odd byte count exercises AudioSink remainder logic
const DEFAULT_DURATION_MS = 160;
const DEFAULT_FIRST_AUDIO_LATENCY_MS = 20;

/**
 * Generates deterministic 24 kHz mono PCM16LE low-level sine tone bytes.
 */
export function makeTonePcm24k(
  byteLength: number,
  freqHz = 380,
  amplitude = 1400,
): Uint8Array {
  const buf = new Uint8Array(byteLength);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const sampleCount = Math.floor(byteLength / 2);
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = Math.round(
      amplitude * Math.sin((2 * Math.PI * freqHz * i) / SAMPLE_RATE),
    );
    view.setInt16(i * 2, sample, true);
  }
  if (byteLength % 2 === 1) {
    buf[byteLength - 1] = 0x2a;
  }
  return buf;
}

/**
 * Scriptable fake TtsAdapter/TtsSession/TtsTurn driven by an injected scheduler.
 */
export class FakeTtsAdapter implements TtsAdapter {
  readonly name = "fake-tts";
  readonly capabilities: TtsCapabilities = {
    streamingInput: true,
    supportsClear: true,
  };
  readonly #scheduler: AdapterScheduler;
  readonly #turns: ScriptedTtsTurn[];
  readonly #openErrors: Array<AdapterError | null>;
  readonly #defaultDurationMs: number;
  readonly #defaultFirstAudioLatencyMs: number;
  readonly #defaultChunkBytes: number;
  readonly sessions: FakeTtsSession[] = [];

  constructor(options: FakeTtsOptions) {
    this.#scheduler = options.scheduler;
    this.#turns = [...(options.turns ?? [])];
    this.#openErrors = [...(options.openErrors ?? [])];
    this.#defaultDurationMs = options.defaultDurationMs ?? DEFAULT_DURATION_MS;
    this.#defaultFirstAudioLatencyMs =
      options.defaultFirstAudioLatencyMs ?? DEFAULT_FIRST_AUDIO_LATENCY_MS;
    this.#defaultChunkBytes = options.defaultChunkBytes ?? DEFAULT_CHUNK_BYTES;
  }

  async open(_cfg: TtsSessionConfig): Promise<FakeTtsSession> {
    void _cfg;
    const nextErr = this.#openErrors.shift() ?? null;
    if (nextErr) {
      throw nextErr;
    }
    const session = new FakeTtsSession(
      this.#scheduler,
      this.#turns,
      this.#defaultDurationMs,
      this.#defaultFirstAudioLatencyMs,
      this.#defaultChunkBytes,
    );
    this.sessions.push(session);
    return session;
  }
}

export class FakeTtsSession implements TtsSession {
  readonly #scheduler: AdapterScheduler;
  readonly #turns: ScriptedTtsTurn[];
  readonly #defaultDurationMs: number;
  readonly #defaultFirstAudioLatencyMs: number;
  readonly #defaultChunkBytes: number;
  readonly startedTurnIds: number[] = [];
  readonly clearedTurnIds: number[] = [];
  readonly pushedTexts: string[] = [];
  #pingCount = 0;
  #closed = false;
  readonly #activeTurns = new Set<FakeTtsTurn>();

  constructor(
    scheduler: AdapterScheduler,
    turns: ScriptedTtsTurn[],
    defaultDurationMs: number,
    defaultFirstAudioLatencyMs: number,
    defaultChunkBytes: number,
  ) {
    this.#scheduler = scheduler;
    this.#turns = turns;
    this.#defaultDurationMs = defaultDurationMs;
    this.#defaultFirstAudioLatencyMs = defaultFirstAudioLatencyMs;
    this.#defaultChunkBytes = defaultChunkBytes;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get pingCount(): number {
    return this.#pingCount;
  }

  ping(): void {
    if (!this.#closed) {
      this.#pingCount += 1;
    }
  }

  startTurn(turnId: number, signal: AbortSignal): TtsTurn {
    const script = this.#turns.shift() ?? {};
    if (script.throwSync && script.error) {
      throw script.error;
    }
    this.startedTurnIds.push(turnId);
    const turn = new FakeTtsTurn({
      turnId,
      signal,
      scheduler: this.#scheduler,
      script,
      defaultDurationMs: this.#defaultDurationMs,
      defaultFirstAudioLatencyMs: this.#defaultFirstAudioLatencyMs,
      defaultChunkBytes: this.#defaultChunkBytes,
      onTextPushed: (text) => this.pushedTexts.push(text),
      onCleared: (id) => this.clearedTurnIds.push(id),
      onFinished: (t) => this.#activeTurns.delete(t),
    });
    this.#activeTurns.add(turn);
    return turn;
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    for (const turn of this.#activeTurns) {
      turn.dispose();
    }
    this.#activeTurns.clear();
  }
}

class FakeTtsTurn implements TtsTurn {
  readonly #turnId: number;
  readonly #signal: AbortSignal;
  readonly #scheduler: AdapterScheduler;
  readonly #script: ScriptedTtsTurn;
  readonly #defaultDurationMs: number;
  readonly #defaultFirstAudioLatencyMs: number;
  readonly #defaultChunkBytes: number;
  readonly #onTextPushed: (text: string) => void;
  readonly #onCleared: (turnId: number) => void;
  readonly #onFinished: (turn: FakeTtsTurn) => void;
  readonly #queue = new AsyncEventQueue<TtsAudioChunk>();
  #textChars = 0;
  #ended = false;
  #disposed = false;
  #cancelTimer: (() => void) | null = null;
  readonly #abortHandler: () => void;

  constructor(params: {
    readonly turnId: number;
    readonly signal: AbortSignal;
    readonly scheduler: AdapterScheduler;
    readonly script: ScriptedTtsTurn;
    readonly defaultDurationMs: number;
    readonly defaultFirstAudioLatencyMs: number;
    readonly defaultChunkBytes: number;
    readonly onTextPushed: (text: string) => void;
    readonly onCleared: (turnId: number) => void;
    readonly onFinished: (turn: FakeTtsTurn) => void;
  }) {
    this.#turnId = params.turnId;
    this.#signal = params.signal;
    this.#scheduler = params.scheduler;
    this.#script = params.script;
    this.#defaultDurationMs = params.defaultDurationMs;
    this.#defaultFirstAudioLatencyMs = params.defaultFirstAudioLatencyMs;
    this.#defaultChunkBytes = params.defaultChunkBytes;
    this.#onTextPushed = params.onTextPushed;
    this.#onCleared = params.onCleared;
    this.#onFinished = params.onFinished;

    this.#abortHandler = () => {
      this.#onCleared(this.#turnId);
      this.dispose();
    };
    if (this.#signal.aborted) {
      this.#abortHandler();
    } else {
      this.#signal.addEventListener("abort", this.#abortHandler, { once: true });
    }
  }

  get audio(): AsyncIterable<TtsAudioChunk> {
    return this.#queue;
  }

  push(text: string): void {
    if (this.#disposed || this.#ended) {
      return;
    }
    this.#textChars += text.length;
    this.#onTextPushed(text);
  }

  end(): void {
    if (this.#disposed || this.#ended) {
      return;
    }
    this.#ended = true;
    const latency =
      this.#script.firstAudioLatencyMs ?? this.#defaultFirstAudioLatencyMs;

    this.#cancelTimer = this.#scheduler.schedule(latency, () => {
      this.#cancelTimer = null;
      if (this.#disposed || this.#signal.aborted) {
        return;
      }
      if (this.#script.error) {
        this.#queue.fail(this.#script.error);
        this.cleanup();
        return;
      }

      const durationMs = this.#script.durationMs ?? this.#defaultDurationMs;
      const evenBytes = Math.max(2, Math.round(durationMs * BYTES_PER_MS) & ~1);
      const totalBytes = evenBytes + (this.#script.trailingOddByte ? 1 : 0);
      const pcm = makeTonePcm24k(totalBytes);
      const chunkBytes = Math.max(
        1,
        this.#script.chunkBytes ?? this.#defaultChunkBytes,
      );

      for (let offset = 0; offset < pcm.byteLength; offset += chunkBytes) {
        const slice = pcm.subarray(
          offset,
          Math.min(offset + chunkBytes, pcm.byteLength),
        );
        this.#queue.push({ type: "audio", pcm24k: slice });
      }
      if (!this.#script.omitFlushed) {
        const usageChars = this.#script.usageChars ?? [];
        if (usageChars.length === 0) {
          this.#queue.push({ type: "flushed", flushedChars: this.#textChars });
        }
        for (const chars of usageChars) {
          this.#queue.push({
            type: "flushed",
            flushedChars: this.#textChars,
            usage: { chars },
          });
        }
      }
      this.#queue.close();
      this.cleanup();
    });
  }

  dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    if (this.#cancelTimer) {
      this.#cancelTimer();
      this.#cancelTimer = null;
    }
    this.#queue.close();
    this.cleanup();
  }

  private cleanup(): void {
    this.#signal.removeEventListener("abort", this.#abortHandler);
    this.#onFinished(this);
  }
}
