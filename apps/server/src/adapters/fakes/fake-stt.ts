import {
  AdapterError,
  type AdapterScheduler,
  type SttAdapter,
  type SttCapabilities,
  type SttEvent,
  type SttSession,
  type SttSessionConfig,
} from "../types.js";
import { AsyncEventQueue } from "./async-queue.js";

export interface ScriptedSttTurn {
  readonly text: string;
  readonly latencyMs?: number;
  readonly fromFinalize?: boolean;
  readonly interimText?: string;
  readonly interimDelayMs?: number;
  readonly error?: AdapterError;
  readonly throwSync?: boolean;
  /**
   * Usage reports of the turn, in ms. Absent or empty: the final event has no
   * `usage`. With n values, the fake sends n final events at the final time:
   * n - 1 events with the text "" and `fromFinalize: false`, then the final
   * event of the script. Each event has the next value in `usage.audioMs`.
   * Only a test sets this option.
   */
  readonly usageAudioMs?: readonly number[];
}

export interface FakeSttOptions {
  readonly scheduler: AdapterScheduler;
  readonly turns?: readonly ScriptedSttTurn[];
  readonly openErrors?: readonly (AdapterError | null)[];
  readonly defaultLatencyMs?: number;
  readonly defaultText?: string;
}

const DEFAULT_STT_LATENCY_MS = 80;

/**
 * Scriptable fake SttAdapter/SttSession driven by an injected AdapterScheduler.
 */
export class FakeSttAdapter implements SttAdapter {
  readonly name = "fake-stt";
  readonly capabilities: SttCapabilities = { streaming: true, partials: true };
  readonly #scheduler: AdapterScheduler;
  readonly #turns: ScriptedSttTurn[];
  readonly #openErrors: Array<AdapterError | null>;
  readonly #defaultLatencyMs: number;
  readonly #defaultText: string;
  readonly sessions: FakeSttSession[] = [];

  constructor(options: FakeSttOptions) {
    this.#scheduler = options.scheduler;
    this.#turns = [...(options.turns ?? [])];
    this.#openErrors = [...(options.openErrors ?? [])];
    this.#defaultLatencyMs = options.defaultLatencyMs ?? DEFAULT_STT_LATENCY_MS;
    this.#defaultText = options.defaultText ?? "";
  }

  async open(_cfg: SttSessionConfig): Promise<FakeSttSession> {
    void _cfg;
    const nextErr = this.#openErrors.shift() ?? null;
    if (nextErr) {
      throw nextErr;
    }
    const session = new FakeSttSession(
      this.#scheduler,
      this.#turns,
      this.#defaultLatencyMs,
      this.#defaultText,
    );
    this.sessions.push(session);
    return session;
  }
}

export class FakeSttSession implements SttSession {
  readonly #scheduler: AdapterScheduler;
  readonly #turns: ScriptedSttTurn[];
  readonly #defaultLatencyMs: number;
  readonly #defaultText: string;
  readonly #events = new AsyncEventQueue<SttEvent>();
  readonly #cancels = new Set<() => void>();
  #closed = false;
  #pushedFrames = 0;
  #keepAliveCount = 0;
  readonly startedTurnIds: number[] = [];
  readonly finalizedTurnIds: number[] = [];

  constructor(
    scheduler: AdapterScheduler,
    turns: ScriptedSttTurn[],
    defaultLatencyMs: number,
    defaultText = "",
  ) {
    this.#scheduler = scheduler;
    this.#turns = turns;
    this.#defaultLatencyMs = defaultLatencyMs;
    this.#defaultText = defaultText;
  }

  get events(): AsyncIterable<SttEvent> {
    return this.#events;
  }

  get pushedFrames(): number {
    return this.#pushedFrames;
  }

  get keepAliveCount(): number {
    return this.#keepAliveCount;
  }

  get closed(): boolean {
    return this.#closed;
  }

  startTurn(turnId: number): void {
    if (!this.#closed) {
      this.startedTurnIds.push(turnId);
    }
  }

  push(_pcm16Frame640B: Uint8Array): void {
    void _pcm16Frame640B;
    if (this.#closed) {
      return;
    }
    this.#pushedFrames += 1;
  }

  keepAlive(): void {
    if (!this.#closed) {
      this.#keepAliveCount += 1;
    }
  }

  injectEvent(event: SttEvent): void {
    if (!this.#closed) {
      this.#events.push(event);
    }
  }

  async finalize(turnId: number): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.finalizedTurnIds.push(turnId);
    const script = this.#turns.shift() ?? { text: this.#defaultText };

    if (script.throwSync && script.error) {
      throw script.error;
    }

    if (script.interimText !== undefined) {
      const interimDelay = script.interimDelayMs ?? 10;
      const cancelInterim = this.#scheduler.schedule(interimDelay, () => {
        this.#cancels.delete(cancelInterim);
        if (!this.#closed) {
          this.#events.push({
            type: "partial",
            turnId,
            text: script.interimText!,
          });
        }
      });
      this.#cancels.add(cancelInterim);
    }

    const latencyMs = script.latencyMs ?? this.#defaultLatencyMs;
    const cancelFinal = this.#scheduler.schedule(latencyMs, () => {
      this.#cancels.delete(cancelFinal);
      if (this.#closed) {
        return;
      }
      if (script.error) {
        this.#events.push({ type: "error", error: script.error });
        return;
      }
      const usageAudioMs = script.usageAudioMs ?? [];
      const lastIndex = usageAudioMs.length - 1;
      for (let i = 0; i < lastIndex; i += 1) {
        this.#events.push({
          type: "final",
          turnId,
          text: "",
          fromFinalize: false,
          usage: { audioMs: usageAudioMs[i]! },
        });
      }
      this.#events.push({
        type: "final",
        turnId,
        text: script.text,
        fromFinalize: script.fromFinalize ?? true,
        ...(lastIndex >= 0 ? { usage: { audioMs: usageAudioMs[lastIndex]! } } : {}),
      });
    });
    this.#cancels.add(cancelFinal);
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
