import WebSocket, { type RawData } from "ws";
import { AsyncEventQueue } from "../fakes/async-queue.js";
import {
  AdapterError,
  type SttAdapter,
  type SttCapabilities,
  type SttEvent,
  type SttSession,
  type SttSessionConfig,
  type SttUsage,
} from "../types.js";

const DEFAULT_DEEPGRAM_WS_BASE = "wss://api.in.deepgram.com";
const DEFAULT_KEEPALIVE_MS = 5_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
/** PCM16 bytes for each ms at 16 kHz mono: 16_000 * 1 * 2 / 1000. */
const DEFAULT_BYTES_PER_MS = 32;

/** Gives the PCM16 bytes for each ms of audio of the session config. */
function pcm16BytesPerMs(cfg: SttSessionConfig): number {
  return (cfg.sampleRate * cfg.channels * 2) / 1000;
}

export interface DeepgramSttOptions {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly model?: string;
  readonly language?: string;
  readonly keepAliveMs?: number;
  readonly handshakeTimeoutMs?: number;
}

export function buildDeepgramSttUrl(
  baseUrl: string,
  cfg: SttSessionConfig,
  model = "nova-3",
  language = "en",
): string {
  const url = new URL("/v1/listen", baseUrl);
  url.searchParams.set("model", model);
  url.searchParams.set("language", language);
  url.searchParams.set("encoding", cfg.encoding);
  url.searchParams.set("sample_rate", String(cfg.sampleRate));
  url.searchParams.set("channels", String(cfg.channels));
  url.searchParams.set("interim_results", "true");
  url.searchParams.set("smart_format", "true");
  url.searchParams.set("numerals", "true");
  url.searchParams.set("endpointing", "false");
  return url.toString();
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

interface RawDeepgramResult {
  readonly type?: string;
  readonly is_final?: boolean;
  readonly from_finalize?: boolean;
  readonly channel?: {
    readonly alternatives?: ReadonlyArray<{
      readonly transcript?: string;
    }>;
  };
  readonly err_code?: string;
  readonly err_msg?: string;
  readonly description?: string;
  readonly message?: string;
}

/**
 * Call-scoped Deepgram Nova-3 live WebSocket STT session.
 * Does not reconnect internally; unexpected socket close fails `events` so runtime emits STT_DROP.
 */
export class DeepgramSttSession implements SttSession {
  readonly #ws: WebSocket;
  readonly #events = new AsyncEventQueue<SttEvent>();
  readonly #pendingFinalizeTurnIds: number[] = [];
  readonly #keepAliveMs: number;
  readonly #bytesPerMs: number;
  /** The bytes that `push` sent to the WebSocket for each turn id. */
  readonly #sentBytesByTurn = new Map<number, number>();
  #keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  #activeTurnId = 0;
  #speechActive = false;
  #lastPushAt = 0;
  #closing = false;
  #closed = false;

  constructor(
    ws: WebSocket,
    keepAliveMs = DEFAULT_KEEPALIVE_MS,
    bytesPerMs = DEFAULT_BYTES_PER_MS,
  ) {
    this.#ws = ws;
    this.#keepAliveMs = keepAliveMs;
    this.#bytesPerMs = bytesPerMs;

    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (isBinary || this.#closed) {
        return;
      }
      this.handleMessage(rawDataToUtf8(data));
    });

    ws.on("close", (code: number, reasonBuf: Buffer) => {
      this.#closed = true;
      this.stopKeepAlive();
      if (!this.#closing) {
        const reason = reasonBuf.toString("utf8");
        this.#events.fail(
          new AdapterError({
            stage: "stt",
            code: "stt_drop",
            message: `Deepgram STT WebSocket closed unexpectedly (code=${code}${reason ? `, reason=${reason}` : ""})`,
            retryable: true,
          }),
        );
        return;
      }
      this.#events.close();
    });

    ws.on("error", (err: Error) => {
      if (this.#closed || this.#closing) {
        return;
      }
      this.#events.push({
        type: "error",
        error: new AdapterError({
          stage: "stt",
          code: "stt_ws_error",
          message: err.message,
          retryable: true,
          cause: err,
        }),
      });
    });

    this.startKeepAlive();
  }

  get events(): AsyncIterable<SttEvent> {
    return this.#events;
  }

  startTurn(turnId: number): void {
    this.#activeTurnId = turnId;
    this.#speechActive = true;
  }

  push(pcm16Frame640B: Uint8Array): void {
    if (this.#closed || this.#closing) {
      return;
    }
    if (this.#ws.readyState !== WebSocket.OPEN) {
      throw new AdapterError({
        stage: "stt",
        code: "stt_not_open",
        message: "Deepgram STT WebSocket is not open",
        retryable: true,
      });
    }
    this.#lastPushAt = Date.now();
    this.#ws.send(pcm16Frame640B, { binary: true });
    const turnId = this.#activeTurnId;
    this.#sentBytesByTurn.set(
      turnId,
      (this.#sentBytesByTurn.get(turnId) ?? 0) + pcm16Frame640B.byteLength,
    );
  }

  keepAlive(): void {
    if (this.#closed || this.#closing || this.#ws.readyState !== WebSocket.OPEN) {
      return;
    }
    this.#ws.send(JSON.stringify({ type: "KeepAlive" }));
  }

  async finalize(turnId: number): Promise<void> {
    if (this.#closed || this.#closing) {
      return;
    }
    if (this.#ws.readyState !== WebSocket.OPEN) {
      throw new AdapterError({
        stage: "stt",
        code: "stt_not_open",
        message: "Deepgram STT WebSocket is not open",
        retryable: true,
      });
    }
    this.#activeTurnId = turnId;
    this.#speechActive = false;
    this.#pendingFinalizeTurnIds.push(turnId);
    this.#ws.send(JSON.stringify({ type: "Finalize" }));
  }

  async close(): Promise<void> {
    if (this.#closed || this.#closing) {
      return;
    }
    this.#closing = true;
    this.stopKeepAlive();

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
          this.#ws.send(JSON.stringify({ type: "CloseStream" }), () => {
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
    this.#events.close();
  }

  private handleMessage(rawText: string): void {
    let parsed: RawDeepgramResult;
    try {
      parsed = JSON.parse(rawText) as RawDeepgramResult;
    } catch {
      return;
    }

    if (parsed.type === "Error" || parsed.type === "error") {
      const detail =
        parsed.err_msg ??
        parsed.description ??
        parsed.message ??
        "Deepgram STT error";
      const message =
        typeof parsed.err_code === "string" && parsed.err_code.length > 0
          ? `[${parsed.err_code}] ${detail}`
          : detail;
      this.#events.push({
        type: "error",
        error: new AdapterError({
          stage: "stt",
          code: "stt_error",
          message,
          retryable: true,
        }),
      });
      return;
    }

    if (parsed.type !== "Results") {
      return;
    }

    const transcript = (
      parsed.channel?.alternatives?.[0]?.transcript ?? ""
    ).trim();
    const isFinal = parsed.is_final === true;
    const fromFinalize = parsed.from_finalize === true;

    const turnId = fromFinalize
      ? (this.#pendingFinalizeTurnIds.shift() ?? this.#activeTurnId)
      : (this.#pendingFinalizeTurnIds[0] ?? this.#activeTurnId);

    if (!isFinal) {
      if (transcript.length > 0 && turnId > 0) {
        this.#events.push({ type: "partial", turnId, text: transcript });
      }
      return;
    }

    if (fromFinalize) {
      if (turnId > 0) {
        this.#events.push({
          type: "final",
          turnId,
          text: transcript,
          fromFinalize: true,
          usage: this.usageOf(turnId),
        });
      }
      return;
    }

    if (transcript.length > 0 && turnId > 0) {
      this.#events.push({
        type: "final",
        turnId,
        text: transcript,
        fromFinalize: false,
        usage: this.usageOf(turnId),
      });
    }
  }

  /** Gives the audio that the adapter sent for `turnId` to this time, in ms. */
  private usageOf(turnId: number): SttUsage {
    const bytes = this.#sentBytesByTurn.get(turnId) ?? 0;
    return { audioMs: Math.round(bytes / this.#bytesPerMs) };
  }

  private startKeepAlive(): void {
    if (this.#keepAliveMs <= 0) {
      return;
    }
    this.#keepAliveTimer = setInterval(() => {
      if (this.#closed || this.#closing || this.#speechActive) {
        return;
      }
      if (Date.now() - this.#lastPushAt >= this.#keepAliveMs) {
        this.keepAlive();
      }
    }, this.#keepAliveMs);
    this.#keepAliveTimer.unref?.();
  }

  private stopKeepAlive(): void {
    if (this.#keepAliveTimer !== null) {
      clearInterval(this.#keepAliveTimer);
      this.#keepAliveTimer = null;
    }
  }
}

/**
 * Deepgram Nova-3 live WebSocket SttAdapter.
 */
export class DeepgramSttAdapter implements SttAdapter {
  readonly name = "deepgram-nova-3";
  readonly capabilities: SttCapabilities = { streaming: true, partials: true };
  readonly #options: DeepgramSttOptions;

  constructor(options: DeepgramSttOptions) {
    this.#options = options;
  }

  async open(cfg: SttSessionConfig): Promise<SttSession> {
    const url = buildDeepgramSttUrl(
      this.#options.baseUrl ?? DEFAULT_DEEPGRAM_WS_BASE,
      cfg,
      this.#options.model,
      this.#options.language,
    );
    const timeoutMs =
      this.#options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    const keepAliveMs = this.#options.keepAliveMs ?? DEFAULT_KEEPALIVE_MS;

    return new Promise<SttSession>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(url, {
        headers: {
          Authorization: `Token ${this.#options.apiKey}`,
        },
        handshakeTimeout: timeoutMs,
      });

      ws.once("open", () => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(new DeepgramSttSession(ws, keepAliveMs, pcm16BytesPerMs(cfg)));
      });

      ws.once("unexpected-response", (_req, res) => {
        if (settled) {
          return;
        }
        settled = true;
        const statusCode = res.statusCode ?? 0;
        const retryable = statusCode !== 401 && statusCode !== 403;
        ws.terminate();
        reject(
          new AdapterError({
            stage: "stt",
            code: retryable ? "stt_connect_failed" : "stt_auth_error",
            message: `Deepgram STT handshake failed with HTTP ${statusCode}`,
            retryable,
            statusCode,
          }),
        );
      });

      ws.once("error", (err: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        reject(
          new AdapterError({
            stage: "stt",
            code: "stt_connect_failed",
            message: err.message,
            retryable: true,
            cause: err,
          }),
        );
      });
    });
  }
}
