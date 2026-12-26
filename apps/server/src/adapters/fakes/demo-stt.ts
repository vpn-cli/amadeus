import type {
  AdapterScheduler,
  SttAdapter,
  SttCapabilities,
  SttEvent,
  SttSession,
  SttSessionConfig,
} from "../types.js";
import { AsyncEventQueue } from "./async-queue.js";

export const DEMO_STT_NAME = "demo-stt";
const DEFAULT_DEMO_STT_LATENCY_MS = 80;

export interface DemoSttAdapterOptions {
  readonly scheduler: AdapterScheduler;
  readonly lines: readonly string[];
  readonly latencyMs?: number;
}

/** The line position of one adapter. Each session of the adapter uses it. */
interface LineCursor {
  next(): string;
}

/**
 * Demo STT of the keyless demo. It does no speech recognition: each finalize
 * call gives the next line of the demo script, in sequence. After the last
 * line, it starts again at line 1. The STT contract has no AbortSignal, so a
 * session stops on close().
 */
export class DemoSttAdapter implements SttAdapter {
  readonly name = DEMO_STT_NAME;
  readonly capabilities: SttCapabilities = { streaming: true, partials: false };
  readonly #scheduler: AdapterScheduler;
  readonly #latencyMs: number;
  readonly #cursor: LineCursor;

  constructor(options: DemoSttAdapterOptions) {
    if (options.lines.length === 0) {
      throw new Error("Invalid demo script: the demo STT needs 1 or more lines");
    }
    const lines = [...options.lines];
    let position = 0;
    this.#cursor = {
      next: (): string => {
        const text = lines[position % lines.length]!;
        position += 1;
        return text;
      },
    };
    this.#scheduler = options.scheduler;
    this.#latencyMs = options.latencyMs ?? DEFAULT_DEMO_STT_LATENCY_MS;
  }

  async open(_cfg: SttSessionConfig): Promise<SttSession> {
    void _cfg;
    return new DemoSttSession(this.#scheduler, this.#latencyMs, this.#cursor);
  }
}

class DemoSttSession implements SttSession {
  readonly #scheduler: AdapterScheduler;
  readonly #latencyMs: number;
  readonly #cursor: LineCursor;
  readonly #events = new AsyncEventQueue<SttEvent>();
  readonly #cancels = new Set<() => void>();
  #closed = false;

  constructor(scheduler: AdapterScheduler, latencyMs: number, cursor: LineCursor) {
    this.#scheduler = scheduler;
    this.#latencyMs = latencyMs;
    this.#cursor = cursor;
  }

  get events(): AsyncIterable<SttEvent> {
    return this.#events;
  }

  startTurn(_turnId: number): void {
    void _turnId;
  }

  push(_pcm16Frame640B: Uint8Array): void {
    void _pcm16Frame640B;
  }

  async finalize(turnId: number): Promise<void> {
    if (this.#closed) {
      return;
    }
    const text = this.#cursor.next();
    const cancel = this.#scheduler.schedule(this.#latencyMs, () => {
      this.#cancels.delete(cancel);
      if (this.#closed) {
        return;
      }
      this.#events.push({ type: "final", turnId, text, fromFinalize: true });
    });
    this.#cancels.add(cancel);
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    for (const cancel of this.#cancels) {
      cancel();
    }
    this.#cancels.clear();
    this.#events.close();
  }
}
