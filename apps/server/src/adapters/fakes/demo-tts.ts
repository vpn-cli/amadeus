import type {
  AdapterScheduler,
  TtsAdapter,
  TtsAudioChunk,
  TtsCapabilities,
  TtsSession,
  TtsSessionConfig,
  TtsTurn,
} from "../types.js";
import { AsyncEventQueue } from "./async-queue.js";
import { makeTonePcm24k } from "./fake-tts.js";

/**
 * Tone TTS adapter of the keyless demo. It makes no network call and reads no
 * configuration. The agent voice of the demo is a tone: the audio length
 * follows the length of the pushed text (chars x msPerChar), so the caption
 * and the audio end at about the same time.
 */
export const DEMO_TTS_NAME = "demo-tts";

/** The byte count of 1 ms of PCM16LE mono 24 kHz audio. */
const BYTES_PER_MS = 48;
const DEFAULT_FIRST_AUDIO_LATENCY_MS = 20;
const DEFAULT_CHUNK_BYTES = 4800;

/**
 * The byte count of the demo audio for a text of `chars` characters:
 * chars x msPerChar ms of PCM16LE mono 24 kHz, even, with a minimum of 2.
 */
export function demoTtsAudioBytes(chars: number, msPerChar: number): number {
  return Math.max(2, Math.round(chars * msPerChar * BYTES_PER_MS) & ~1);
}

export interface DemoTtsAdapterOptions {
  readonly scheduler: AdapterScheduler;
  readonly msPerChar: number;
  readonly firstAudioLatencyMs?: number;
  readonly chunkBytes?: number;
}

interface DemoTtsSettings {
  readonly scheduler: AdapterScheduler;
  readonly msPerChar: number;
  readonly firstAudioLatencyMs: number;
  readonly chunkBytes: number;
}

export class DemoTtsAdapter implements TtsAdapter {
  readonly name = DEMO_TTS_NAME;
  readonly capabilities: TtsCapabilities = {
    streamingInput: true,
    supportsClear: true,
  };
  readonly #settings: DemoTtsSettings;

  constructor(options: DemoTtsAdapterOptions) {
    const chunkBytes = Math.max(
      2,
      Math.floor(options.chunkBytes ?? DEFAULT_CHUNK_BYTES) & ~1,
    );
    this.#settings = {
      scheduler: options.scheduler,
      msPerChar: options.msPerChar,
      firstAudioLatencyMs:
        options.firstAudioLatencyMs ?? DEFAULT_FIRST_AUDIO_LATENCY_MS,
      chunkBytes,
    };
  }

  async open(_cfg: TtsSessionConfig): Promise<TtsSession> {
    void _cfg;
    return new DemoTtsSession(this.#settings);
  }
}

class DemoTtsSession implements TtsSession {
  readonly #settings: DemoTtsSettings;
  readonly #openTurns = new Set<DemoTtsTurn>();
  #closed = false;

  constructor(settings: DemoTtsSettings) {
    this.#settings = settings;
  }

  ping(): void {
    // The demo has no connection to keep open.
  }

  startTurn(_turnId: number, signal: AbortSignal): TtsTurn {
    void _turnId;
    const turn = new DemoTtsTurn(this.#settings, signal, (t) =>
      this.#openTurns.delete(t),
    );
    if (this.#closed) {
      turn.dispose();
      return turn;
    }
    if (!turn.disposed) {
      this.#openTurns.add(turn);
    }
    return turn;
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    for (const turn of [...this.#openTurns]) {
      turn.dispose();
    }
    this.#openTurns.clear();
  }
}

class DemoTtsTurn implements TtsTurn {
  readonly #settings: DemoTtsSettings;
  readonly #signal: AbortSignal;
  readonly #onFinished: (turn: DemoTtsTurn) => void;
  readonly #queue = new AsyncEventQueue<TtsAudioChunk>();
  readonly #abortHandler: () => void;
  readonly audio: AsyncIterable<TtsAudioChunk>;
  #totalChars = 0;
  #ended = false;
  #disposed = false;
  #cancelTimer: (() => void) | null = null;

  constructor(
    settings: DemoTtsSettings,
    signal: AbortSignal,
    onFinished: (turn: DemoTtsTurn) => void,
  ) {
    this.#settings = settings;
    this.#signal = signal;
    this.#onFinished = onFinished;
    this.#abortHandler = () => this.dispose();

    // Examine the turn state before each chunk: after an abort or a close,
    // the iterable ends, also when chunks that the consumer did not read are
    // still in the queue.
    const source = this.#queue;
    this.audio = {
      [Symbol.asyncIterator]: (): AsyncIterator<TtsAudioChunk> => {
        const inner = source[Symbol.asyncIterator]();
        return {
          next: async (): Promise<IteratorResult<TtsAudioChunk>> => {
            if (this.#stopped()) {
              return { value: undefined, done: true };
            }
            const result = await inner.next();
            if (!result.done && this.#stopped()) {
              return { value: undefined, done: true };
            }
            return result;
          },
        };
      },
    };

    if (signal.aborted) {
      this.dispose();
    } else {
      signal.addEventListener("abort", this.#abortHandler, { once: true });
    }
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  push(text: string): void {
    if (this.#stopped() || this.#ended) {
      return;
    }
    this.#totalChars += text.length;
  }

  end(): void {
    if (this.#stopped() || this.#ended) {
      return;
    }
    this.#ended = true;
    this.#cancelTimer = this.#settings.scheduler.schedule(
      this.#settings.firstAudioLatencyMs,
      () => {
        this.#cancelTimer = null;
        if (this.#stopped()) {
          return;
        }
        this.#emitAudio();
      },
    );
  }

  /** Stops the turn: cancels the timer and ends the audio iterable. Safe to call again. */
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
    this.#finish();
  }

  #stopped(): boolean {
    return this.#disposed || this.#signal.aborted;
  }

  #emitAudio(): void {
    const { msPerChar, chunkBytes } = this.#settings;
    const pcm = makeTonePcm24k(demoTtsAudioBytes(this.#totalChars, msPerChar));
    for (let offset = 0; offset < pcm.byteLength; offset += chunkBytes) {
      this.#queue.push({
        type: "audio",
        pcm24k: pcm.subarray(offset, Math.min(offset + chunkBytes, pcm.byteLength)),
      });
    }
    this.#queue.push({ type: "flushed", flushedChars: this.#totalChars });
    this.#queue.close();
    this.#finish();
  }

  #finish(): void {
    this.#signal.removeEventListener("abort", this.#abortHandler);
    this.#onFinished(this);
  }
}
