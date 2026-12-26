import type { IncomingMessage } from "node:http";
import WebSocket, { type RawData } from "ws";
import { countTtsChars } from "../../usage/measure.js";
import {
  AdapterError,
  type TtsAdapter,
  type TtsAudioChunk,
  type TtsSession,
  type TtsSessionConfig,
  type TtsTurn,
} from "../types.js";

const DEFAULT_TTS_BASE_URL = "wss://api.in.deepgram.com/v1/speak";
export const DEFAULT_TTS_MODEL = "aura-2-phoebe-en";
const DEFAULT_PING_INTERVAL_MS = 20_000;
const FLUSH_DEGRADE_WINDOW_MS = 60_000;

export interface DeepgramTtsWarningInfo {
  readonly code: string;
  readonly description: string;
}

export interface DeepgramTtsLogger {
  info?(obj: Record<string, unknown>, msg: string): void;
}

export interface DeepgramTtsAdapterOptions {
  readonly apiKey: string;
  readonly model?: string;
  readonly baseUrl?: string;
  readonly pingIntervalMs?: number;
  readonly now?: () => number;
  readonly perfNow?: () => number;
  readonly onFlushWarning?: (at: number, info: DeepgramTtsWarningInfo) => void;
  readonly logger?: DeepgramTtsLogger;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

class AsyncAudioQueue implements AsyncIterable<TtsAudioChunk> {
  readonly #items: TtsAudioChunk[] = [];
  readonly #waiters: Array<{
    readonly resolve: (res: IteratorResult<TtsAudioChunk>) => void;
    readonly reject: (err: unknown) => void;
  }> = [];
  #closed = false;
  #error: unknown = null;

  push(item: TtsAudioChunk): void {
    if (this.#closed) {
      return;
    }
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter.resolve({ value: item, done: false });
      return;
    }
    this.#items.push(item);
  }

  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    while (this.#waiters.length > 0) {
      this.#waiters.shift()!.resolve({ value: undefined, done: true });
    }
  }

  fail(err: unknown): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#error = err;
    while (this.#waiters.length > 0) {
      this.#waiters.shift()!.reject(err);
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<TtsAudioChunk> {
    return {
      next: () => {
        if (this.#items.length > 0) {
          return Promise.resolve({
            value: this.#items.shift()!,
            done: false,
          });
        }
        if (this.#error !== null) {
          const err = this.#error;
          this.#error = null;
          return Promise.reject(err);
        }
        if (this.#closed) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve, reject) => {
          this.#waiters.push({ resolve, reject });
        });
      },
    };
  }
}

function toUint8Array(data: RawData): Uint8Array {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data);
  }
  return new Uint8Array(data);
}

function rawDataToUtf8(data: RawData): string {
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}

function isFlushRateLimitNotice(code: string, description: string): boolean {
  const haystack = `${code} ${description}`.toLowerCase();
  return (
    /flush/.test(haystack) &&
    /(limit|many|20|60|cannot process|window|rate|throttl)/.test(haystack)
  );
}

function isAuthErrorNotice(code: string, description: string): boolean {
  return /401|403|unauth|invalid.*key|forbidden|permission/i.test(
    `${code} ${description}`,
  );
}

/**
 * Builds the Deepgram Aura-2 streaming TTS WebSocket URL.
 */
export function buildDeepgramTtsUrl(
  cfg: TtsSessionConfig,
  options: { readonly model?: string; readonly baseUrl?: string } = {},
): string {
  const url = new URL(options.baseUrl ?? DEFAULT_TTS_BASE_URL);
  url.searchParams.set("model", options.model ?? DEFAULT_TTS_MODEL);
  url.searchParams.set("encoding", cfg.encoding);
  url.searchParams.set("sample_rate", String(cfg.sampleRate));
  return url.toString();
}

interface ActiveTurnState {
  readonly turnId: number;
  readonly socketTurnIndex: number;
  readonly queue: AsyncAudioQueue;
  readonly signal: AbortSignal;
  readonly abortHandler: () => void;
  charsPushed: number;
  /** The Unicode code points of the text of all `Speak` messages of this TtsTurn. */
  codePointsPushed: number;
  sentFlushes: number;
  receivedFlushes: number;
  firstPushSent: boolean;
  spokenSinceLastFlush: boolean;
  ended: boolean;
  aborted: boolean;
  firstSpeakAt: number | null;
  firstFlushAt: number | null;
  firstAudioAt: number | null;
  timingLogged: boolean;
}

/**
 * Call-scoped Deepgram Aura-2 WebSocket TTS session.
 * Maintains one socket per call, pings via WS frames (never `KeepAlive`),
 * sends `Clear` on abort while dropping stale audio until `Cleared`, and
 * degrades Sentence 1 `Flush` for 60 s on a Flush-limit `Warning`.
 * A new turn does not cancel the turn before it: Deepgram answers in the
 * order of the requests, so the earlier turn keeps its audio and `Flushed`
 * events until its last `Flushed` (for example a lead-in before a tool reply).
 */
export class DeepgramTtsSession implements TtsSession {
  readonly #ws: WebSocket;
  readonly #now: () => number;
  readonly #perfNow: () => number;
  readonly #onFlushWarning:
    | ((at: number, info: DeepgramTtsWarningInfo) => void)
    | undefined;
  readonly #logger: DeepgramTtsLogger | undefined;
  readonly #socketOpenedAt: number;
  readonly #socketOpenMs: number | null;
  #pingTimer: ReturnType<typeof setInterval> | null = null;
  #flushDegradedUntil = 0;
  #pendingClears = 0;
  #turnCount = 0;
  #lastTurnEndAt: number | null = null;
  #activeTurn: ActiveTurnState | null = null;
  /**
   * Turns that a later `startTurn` replaced while Deepgram still owed them a `Flushed`.
   * The next audio and `Flushed` go to the first of these turns, then to `#activeTurn`.
   */
  readonly #drainingTurns: ActiveTurnState[] = [];
  #closing = false;
  #closed = false;

  constructor(
    ws: WebSocket,
    options: {
      readonly pingIntervalMs?: number;
      readonly now?: () => number;
      readonly perfNow?: () => number;
      readonly onFlushWarning?: (at: number, info: DeepgramTtsWarningInfo) => void;
      readonly logger?: DeepgramTtsLogger;
      readonly openedAt?: number;
      readonly socketOpenMs?: number;
    } = {},
  ) {
    this.#ws = ws;
    this.#now = options.now ?? (() => Date.now());
    this.#perfNow = options.perfNow ?? (() => performance.now());
    this.#onFlushWarning = options.onFlushWarning;
    this.#logger = options.logger;
    this.#socketOpenedAt = options.openedAt ?? this.#perfNow();
    this.#socketOpenMs = options.socketOpenMs ?? null;

    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (this.#closed) {
        return;
      }
      if (isBinary) {
        this.handleBinary(toUint8Array(data));
        return;
      }
      this.handleControlMessage(rawDataToUtf8(data));
    });

    ws.on("close", (code: number, reasonBuf: Buffer) => {
      this.#closed = true;
      this.stopPingTimer();
      const reason = reasonBuf.toString("utf8");
      for (const turn of this.takeOpenTurns()) {
        turn.signal.removeEventListener("abort", turn.abortHandler);
        this.logTurnTiming(turn, "closed");
        if (this.#closing) {
          turn.queue.close();
        } else {
          turn.queue.fail(
            new AdapterError({
              stage: "tts",
              code: "tts_drop",
              message: `Deepgram TTS WebSocket closed unexpectedly (code=${code}${reason ? `, reason=${reason}` : ""})`,
              retryable: true,
            }),
          );
        }
      }
    });

    ws.on("error", (err: Error) => {
      if (this.#closed || this.#closing) {
        return;
      }
      for (const turn of this.takeOpenTurns()) {
        turn.signal.removeEventListener("abort", turn.abortHandler);
        this.logTurnTiming(turn, "error");
        turn.queue.fail(
          new AdapterError({
            stage: "tts",
            code: "tts_ws_error",
            message: err.message,
            retryable: true,
            cause: err,
          }),
        );
      }
    });

    const pingMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    if (pingMs > 0) {
      this.#pingTimer = setInterval(() => {
        this.ping();
      }, pingMs);
      this.#pingTimer.unref?.();
    }
  }

  ping(): void {
    if (this.#closed || this.#closing || this.#ws.readyState !== WebSocket.OPEN) {
      return;
    }
    this.#ws.ping();
  }

  startTurn(turnId: number, signal: AbortSignal): TtsTurn {
    if (this.#closed || this.#closing || this.#ws.readyState !== WebSocket.OPEN) {
      throw new AdapterError({
        stage: "tts",
        code: "tts_not_open",
        message: "Deepgram TTS WebSocket is not open",
        retryable: true,
      });
    }

    const prev = this.#activeTurn;
    if (prev) {
      // Deepgram still sends the audio and the Flushed of prev before the audio of the
      // new turn. End prev, and keep it open until its last Flushed.
      this.endTurn(prev);
      if (this.#activeTurn === prev) {
        this.#activeTurn = null;
        this.#drainingTurns.push(prev);
      }
    }

    this.#turnCount += 1;
    const queue = new AsyncAudioQueue();
    const state: ActiveTurnState = {
      turnId,
      socketTurnIndex: this.#turnCount,
      queue,
      signal,
      abortHandler: () => this.abortTurn(state),
      charsPushed: 0,
      codePointsPushed: 0,
      sentFlushes: 0,
      receivedFlushes: 0,
      firstPushSent: false,
      spokenSinceLastFlush: false,
      ended: false,
      aborted: false,
      firstSpeakAt: null,
      firstFlushAt: null,
      firstAudioAt: null,
      timingLogged: false,
    };

    if (signal.aborted) {
      state.aborted = true;
      queue.close();
      return {
        push: () => {},
        end: () => {},
        audio: queue,
      };
    }

    signal.addEventListener("abort", state.abortHandler, { once: true });
    this.#activeTurn = state;

    return {
      push: (text: string) => this.pushText(state, text),
      end: () => this.endTurn(state),
      audio: queue,
    };
  }

  async close(): Promise<void> {
    if (this.#closed || this.#closing) {
      return;
    }
    this.#closing = true;
    this.stopPingTimer();

    for (const turn of this.takeOpenTurns()) {
      turn.signal.removeEventListener("abort", turn.abortHandler);
      this.logTurnTiming(turn, "closed");
      turn.queue.close();
    }

    if (this.#ws.readyState === WebSocket.OPEN) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = (): void => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          if (this.#ws.readyState !== WebSocket.CLOSED) {
            this.#ws.terminate();
          }
          done();
        }, 250);
        this.#ws.once("close", done);
        try {
          this.#ws.send(JSON.stringify({ type: "Close" }), () => {
            if (this.#ws.readyState === WebSocket.OPEN) {
              this.#ws.close(1000, "session_closed");
            } else {
              done();
            }
          });
        } catch {
          if (this.#ws.readyState === WebSocket.OPEN) {
            this.#ws.close(1000, "session_closed");
          } else {
            done();
          }
        }
      });
    } else if (this.#ws.readyState === WebSocket.CONNECTING) {
      this.#ws.terminate();
    }
    this.#closed = true;
  }

  private pushText(turn: ActiveTurnState, text: string): void {
    if (
      turn.ended ||
      turn.aborted ||
      this.#closed ||
      this.#closing ||
      this.#activeTurn !== turn
    ) {
      return;
    }
    if (text.length === 0) {
      return;
    }
    if (this.#ws.readyState !== WebSocket.OPEN) {
      throw new AdapterError({
        stage: "tts",
        code: "tts_not_open",
        message: "Deepgram TTS WebSocket is not open",
        retryable: true,
      });
    }

    const isFirstPush = !turn.firstPushSent;
    turn.firstPushSent = true;
    turn.charsPushed += text.length;
    turn.codePointsPushed += countTtsChars(text);
    if (turn.firstSpeakAt === null) {
      turn.firstSpeakAt = this.#perfNow();
    }
    this.#ws.send(JSON.stringify({ type: "Speak", text }));

    const degraded = this.#now() < this.#flushDegradedUntil;
    if (isFirstPush && !degraded) {
      if (turn.firstFlushAt === null) {
        turn.firstFlushAt = this.#perfNow();
      }
      this.#ws.send(JSON.stringify({ type: "Flush" }));
      turn.sentFlushes += 1;
      turn.spokenSinceLastFlush = false;
    } else {
      turn.spokenSinceLastFlush = true;
    }
  }

  private endTurn(turn: ActiveTurnState): void {
    if (
      turn.ended ||
      turn.aborted ||
      this.#closed ||
      this.#closing ||
      this.#activeTurn !== turn
    ) {
      return;
    }
    turn.ended = true;

    if (turn.charsPushed === 0 && turn.sentFlushes === 0) {
      this.finishTurn(turn);
      return;
    }

    if (turn.spokenSinceLastFlush || turn.sentFlushes === 0) {
      if (this.#ws.readyState === WebSocket.OPEN) {
        if (turn.firstFlushAt === null) {
          turn.firstFlushAt = this.#perfNow();
        }
        this.#ws.send(JSON.stringify({ type: "Flush" }));
        turn.sentFlushes += 1;
        turn.spokenSinceLastFlush = false;
      }
    }

    if (turn.receivedFlushes >= turn.sentFlushes) {
      this.finishTurn(turn);
    }
  }

  private abortTurn(turn: ActiveTurnState): void {
    if (turn.aborted) {
      return;
    }
    turn.aborted = true;
    this.logTurnTiming(turn, "aborted");
    turn.queue.close();

    if (this.#drainingTurns.includes(turn)) {
      // A Clear also removes the text of the newer turns. The turn stays in the list,
      // so that its remaining audio and Flushed events go to no turn.
      return;
    }
    if (this.#activeTurn === turn) {
      this.#activeTurn = null;
    }

    if (!this.#closed && !this.#closing && this.#ws.readyState === WebSocket.OPEN) {
      this.#pendingClears += 1;
      this.#ws.send(JSON.stringify({ type: "Clear" }));
      // The Clear also removes the audio that Deepgram still owes the draining turns.
      for (const draining of this.#drainingTurns.splice(0)) {
        draining.aborted = true;
        draining.signal.removeEventListener("abort", draining.abortHandler);
        this.logTurnTiming(draining, "aborted");
        draining.queue.close();
      }
    }
  }

  /** The turn that owns the next audio and `Flushed` from Deepgram. */
  private receivingTurn(): ActiveTurnState | null {
    return this.#drainingTurns[0] ?? this.#activeTurn;
  }

  /** Removes and returns each open turn: the draining turns first, then the active turn. */
  private takeOpenTurns(): ActiveTurnState[] {
    const turns = this.#drainingTurns.splice(0);
    if (this.#activeTurn) {
      turns.push(this.#activeTurn);
      this.#activeTurn = null;
    }
    return turns;
  }

  /** Removes a turn that got its last `Flushed`, logs its timing once and closes its audio queue. */
  private finishTurn(turn: ActiveTurnState): void {
    turn.signal.removeEventListener("abort", turn.abortHandler);
    if (this.#activeTurn === turn) {
      this.#activeTurn = null;
    }
    const drainingIdx = this.#drainingTurns.indexOf(turn);
    if (drainingIdx >= 0) {
      this.#drainingTurns.splice(drainingIdx, 1);
    }
    this.logTurnTiming(turn, "ended");
    turn.queue.close();
  }

  private handleBinary(pcm24k: Uint8Array): void {
    if (this.#pendingClears > 0) {
      return;
    }
    const turn = this.receivingTurn();
    if (!turn || turn.aborted) {
      return;
    }
    if (turn.firstAudioAt === null) {
      turn.firstAudioAt = this.#perfNow();
    }
    turn.queue.push({ type: "audio", pcm24k });
  }

  private handleControlMessage(rawText: string): void {
    let parsed: Record<string, unknown>;
    try {
      const obj = JSON.parse(rawText) as unknown;
      if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
        return;
      }
      parsed = obj as Record<string, unknown>;
    } catch {
      return;
    }

    const msgType = typeof parsed.type === "string" ? parsed.type : "";
    if (msgType === "Cleared") {
      if (this.#pendingClears > 0) {
        this.#pendingClears -= 1;
      }
      return;
    }

    if (msgType === "Flushed") {
      if (this.#pendingClears > 0) {
        return;
      }
      const turn = this.receivingTurn();
      if (!turn) {
        return;
      }
      // An aborted draining turn also counts its Flushed, so that the next turn does not get it.
      turn.receivedFlushes += 1;
      if (!turn.aborted) {
        turn.queue.push({
          type: "flushed",
          flushedChars: turn.charsPushed,
          usage: { chars: turn.codePointsPushed },
        });
      }
      if (
        turn.ended &&
        !turn.spokenSinceLastFlush &&
        turn.receivedFlushes >= turn.sentFlushes
      ) {
        this.finishTurn(turn);
      }
      return;
    }

    if (msgType === "Warning") {
      const code = String(parsed.code ?? parsed.warn_code ?? "WARNING");
      const description = String(
        parsed.description ?? parsed.warn_msg ?? parsed.message ?? "",
      );
      if (isFlushRateLimitNotice(code, description)) {
        const at = this.#now();
        this.#flushDegradedUntil = at + FLUSH_DEGRADE_WINDOW_MS;
        this.#onFlushWarning?.(at, { code, description });
      }
      return;
    }

    if (msgType === "Error") {
      const rawCode = String(parsed.code ?? parsed.err_code ?? "TTS_ERROR");
      const description = String(
        parsed.description ?? parsed.err_msg ?? parsed.message ?? "Deepgram TTS error",
      );
      const isAuth = isAuthErrorNotice(rawCode, description);
      for (const turn of this.takeOpenTurns()) {
        turn.signal.removeEventListener("abort", turn.abortHandler);
        this.logTurnTiming(turn, "error");
        turn.queue.fail(
          new AdapterError({
            stage: "tts",
            code: isAuth ? "tts_auth_error" : "tts_error",
            message: description ? `[${rawCode}] ${description}` : rawCode,
            retryable: !isAuth,
          }),
        );
      }
    }
  }

  private logTurnTiming(
    turn: ActiveTurnState,
    outcome: "ended" | "aborted" | "closed" | "error",
  ): void {
    if (turn.timingLogged) {
      return;
    }
    turn.timingLogged = true;
    const prevTurnEndAt = this.#lastTurnEndAt;
    this.#lastTurnEndAt = this.#perfNow();

    this.#logger?.info?.(
      {
        event: "tts_turn_timing",
        turn_id: turn.turnId,
        socket_turn_index: turn.socketTurnIndex,
        socket_open_ms: this.#socketOpenMs,
        t_open_to_first_speak_ms:
          turn.firstSpeakAt !== null
            ? round1(Math.max(0, turn.firstSpeakAt - this.#socketOpenedAt))
            : null,
        t_prev_turn_end_to_first_speak_ms:
          prevTurnEndAt !== null && turn.firstSpeakAt !== null
            ? round1(Math.max(0, turn.firstSpeakAt - prevTurnEndAt))
            : null,
        t_first_speak_to_first_audio_ms:
          turn.firstSpeakAt !== null && turn.firstAudioAt !== null
            ? round1(Math.max(0, turn.firstAudioAt - turn.firstSpeakAt))
            : null,
        t_first_flush_to_first_audio_ms:
          turn.firstFlushAt !== null && turn.firstAudioAt !== null
            ? round1(Math.max(0, turn.firstAudioAt - turn.firstFlushAt))
            : null,
        chars_pushed: turn.charsPushed,
        outcome,
      },
      "tts_turn_timing",
    );
  }

  private stopPingTimer(): void {
    if (this.#pingTimer !== null) {
      clearInterval(this.#pingTimer);
      this.#pingTimer = null;
    }
  }
}

/**
 * Deepgram Aura-2 streaming TTS adapter (`wss://api.in.deepgram.com/v1/speak`).
 */
export class DeepgramTtsAdapter implements TtsAdapter {
  readonly name = "deepgram-aura-2" as const;
  readonly model: string;
  readonly capabilities = {
    streamingInput: true,
    supportsClear: true,
  } as const;

  readonly #apiKey: string;
  readonly #baseUrl: string | undefined;
  readonly #pingIntervalMs: number | undefined;
  readonly #now: (() => number) | undefined;
  readonly #perfNow: (() => number) | undefined;
  readonly #onFlushWarning:
    | ((at: number, info: DeepgramTtsWarningInfo) => void)
    | undefined;
  readonly #logger: DeepgramTtsLogger | undefined;

  constructor(options: DeepgramTtsAdapterOptions) {
    this.#apiKey = options.apiKey;
    this.model = options.model ?? DEFAULT_TTS_MODEL;
    this.#baseUrl = options.baseUrl;
    this.#pingIntervalMs = options.pingIntervalMs;
    this.#now = options.now;
    this.#perfNow = options.perfNow;
    this.#onFlushWarning = options.onFlushWarning;
    this.#logger = options.logger;
  }

  async open(cfg: TtsSessionConfig): Promise<TtsSession> {
    const url = buildDeepgramTtsUrl(cfg, {
      model: this.model,
      ...(this.#baseUrl !== undefined ? { baseUrl: this.#baseUrl } : {}),
    });
    const perfNow = this.#perfNow ?? (() => performance.now());
    const openStartedAt = perfNow();

    const { ws, openedAt } = await new Promise<{
      readonly ws: WebSocket;
      readonly openedAt: number;
    }>((resolve, reject) => {
      const socket = new WebSocket(url, {
        headers: {
          Authorization: `Token ${this.#apiKey}`,
        },
      });
      let settled = false;
      let rejectedStatusCode: number | undefined;

      socket.once("unexpected-response", (_req, res: IncomingMessage) => {
        rejectedStatusCode = res.statusCode ?? 502;
        if (settled) {
          return;
        }
        settled = true;
        socket.terminate();
        const retryable =
          rejectedStatusCode !== 401 &&
          rejectedStatusCode !== 403 &&
          rejectedStatusCode !== 404;
        reject(
          new AdapterError({
            stage: "tts",
            code: retryable ? "tts_connect_failed" : "tts_auth_error",
            message: `Deepgram TTS handshake rejected (${rejectedStatusCode})`,
            retryable,
            statusCode: rejectedStatusCode,
          }),
        );
      });

      socket.once("open", () => {
        if (settled) {
          return;
        }
        settled = true;
        resolve({ ws: socket, openedAt: perfNow() });
      });

      socket.once("error", (err: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        reject(
          new AdapterError({
            stage: "tts",
            code: "tts_connect_failed",
            message: err.message,
            retryable: rejectedStatusCode === undefined,
            ...(rejectedStatusCode !== undefined
              ? { statusCode: rejectedStatusCode }
              : {}),
            cause: err,
          }),
        );
      });
    });

    return new DeepgramTtsSession(ws, {
      ...(this.#pingIntervalMs !== undefined
        ? { pingIntervalMs: this.#pingIntervalMs }
        : {}),
      ...(this.#now !== undefined ? { now: this.#now } : {}),
      ...(this.#perfNow !== undefined ? { perfNow: this.#perfNow } : {}),
      ...(this.#onFlushWarning !== undefined
        ? { onFlushWarning: this.#onFlushWarning }
        : {}),
      ...(this.#logger !== undefined ? { logger: this.#logger } : {}),
      openedAt,
      socketOpenMs: round1(Math.max(0, openedAt - openStartedAt)),
    });
  }
}
