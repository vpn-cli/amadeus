import { randomUUID } from "node:crypto";
import {
  Agent,
  fetch as undiciFetch,
  type Dispatcher,
  type RequestInit as UndiciRequestInit,
  type Response as UndiciResponse,
} from "undici";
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

const DEFAULT_GROQ_BASE_URL = "https://api.groq.com/openai/v1";
export const DEFAULT_GROQ_WHISPER_MODEL = "whisper-large-v3-turbo";
export const DEFAULT_GROQ_WHISPER_LANGUAGE = "en";
const WHISPER_RESPONSE_FORMAT = "json";
const WAV_HEADER_BYTES = 44;

/**
 * The minimum audio that Groq bills for one transcription request, in ms.
 * Source: docs/ARCHITECTURE.md section 2, the row "STT (batch)": "`10 s` min billed/req".
 * No provider bill confirmed this value.
 */
export const GROQ_WHISPER_MIN_BILLED_AUDIO_MS = 10_000;

export const GROQ_WHISPER_AGENT_OPTIONS = {
  allowH2: true,
  keepAliveTimeout: 60_000,
  keepAliveMaxTimeout: 600_000,
  connect: { timeout: 5_000 },
} as const;

export type GroqWhisperFetchLike = (
  input: string | URL,
  init?: UndiciRequestInit,
) => Promise<UndiciResponse>;

export interface GroqWhisperSttOptions {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly model?: string;
  readonly language?: string;
  readonly dispatcher?: Dispatcher;
  readonly fetchFn?: GroqWhisperFetchLike;
  readonly prewarm?: boolean;
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

/**
 * Wraps raw PCM16LE bytes in a standard 44-byte RIFF/WAVE header.
 */
export function encodePcm16MonoWav(
  pcmBytes: Uint8Array,
  sampleRate: number,
  channels = 1,
): Uint8Array {
  const dataByteLength = pcmBytes.byteLength;
  const bitsPerSample = 16;
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;

  const out = new Uint8Array(WAV_HEADER_BYTES + dataByteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, dataByteLength, true);

  out.set(pcmBytes, WAV_HEADER_BYTES);
  return out;
}

/**
 * Builds an RFC 7578 multipart/form-data payload for Groq audio transcriptions.
 */
export function buildWhisperMultipartBody(options: {
  readonly wavBuffer: Uint8Array;
  readonly model: string;
  readonly language: string;
  readonly responseFormat?: string;
  readonly boundary?: string;
}): { readonly contentType: string; readonly body: Uint8Array } {
  const boundary =
    options.boundary ?? `----AmadeusWhisper${randomUUID().replaceAll("-", "")}`;
  const fields: ReadonlyArray<readonly [string, string]> = [
    ["model", options.model],
    ["language", options.language],
    ["response_format", options.responseFormat ?? WHISPER_RESPONSE_FORMAT],
  ];

  const parts: Uint8Array[] = [];
  for (const [name, value] of fields) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        "utf8",
      ),
    );
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="turn.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
      "utf8",
    ),
  );
  parts.push(options.wavBuffer);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"));

  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: new Uint8Array(Buffer.concat(parts)),
  };
}

function concatUint8Arrays(
  chunks: readonly Uint8Array[],
  totalBytes: number,
): Uint8Array {
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function extractHttpErrorMessage(statusCode: number, rawBody: string): string {
  let message = `Groq Whisper HTTP ${statusCode}`;
  try {
    const parsed = JSON.parse(rawBody) as {
      error?: { message?: unknown };
      message?: unknown;
    };
    const msg = parsed.error?.message ?? parsed.message;
    if (typeof msg === "string" && msg.trim().length > 0) {
      message = msg.trim();
    }
  } catch {
    const trimmed = rawBody.trim();
    if (trimmed.length > 0) {
      message = `${message}: ${trimmed.slice(0, 200)}`;
    }
  }
  return message;
}

function mapWhisperHttpError(statusCode: number, rawBody: string): AdapterError {
  const message = extractHttpErrorMessage(statusCode, rawBody);
  if (statusCode === 401 || statusCode === 403) {
    return new AdapterError({
      stage: "stt",
      code: "stt_auth_error",
      message,
      retryable: false,
      statusCode,
    });
  }
  if (
    statusCode === 400 ||
    statusCode === 404 ||
    statusCode === 413 ||
    statusCode === 422
  ) {
    return new AdapterError({
      stage: "stt",
      code: "stt_error",
      message,
      retryable: false,
      statusCode,
    });
  }
  return new AdapterError({
    stage: "stt",
    code: "stt_error",
    message,
    retryable: true,
    statusCode,
  });
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  return err instanceof Error && err.name === "AbortError";
}

interface GroqWhisperSessionParams {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly language: string;
  readonly cfg: SttSessionConfig;
  readonly dispatcher: Dispatcher;
  readonly ownsDispatcher: boolean;
  readonly fetchFn: GroqWhisperFetchLike;
}

/**
 * Call-scoped batch STT session backed by Groq's OpenAI-compatible
 * `/openai/v1/audio/transcriptions` endpoint over an `undici` HTTP/2 `Agent`.
 */
export class GroqWhisperSttSession implements SttSession {
  readonly #apiKey: string;
  readonly #transcriptionsUrl: string;
  readonly #model: string;
  readonly #language: string;
  readonly #cfg: SttSessionConfig;
  readonly #dispatcher: Dispatcher;
  readonly #ownsDispatcher: boolean;
  readonly #fetchFn: GroqWhisperFetchLike;
  readonly #events = new AsyncEventQueue<SttEvent>();

  #pcmChunks: Uint8Array[] = [];
  #totalPcmBytes = 0;
  #inFlightAbort: AbortController | null = null;
  /** The billed audio of each turn id, in ms. A request adds to it when the adapter sends it. */
  readonly #billedMsByTurn = new Map<number, number>();
  #closing = false;
  #closed = false;

  constructor(params: GroqWhisperSessionParams) {
    this.#apiKey = params.apiKey;
    this.#transcriptionsUrl = `${params.baseUrl}/audio/transcriptions`;
    this.#model = params.model;
    this.#language = params.language;
    this.#cfg = params.cfg;
    this.#dispatcher = params.dispatcher;
    this.#ownsDispatcher = params.ownsDispatcher;
    this.#fetchFn = params.fetchFn;
  }

  get events(): AsyncIterable<SttEvent> {
    return this.#events;
  }

  startTurn(turnId: number): void {
    void turnId;
    if (this.#closed || this.#closing) {
      return;
    }
    this.abortInFlight();
    this.#pcmChunks = [];
    this.#totalPcmBytes = 0;
  }

  push(pcm16Frame640B: Uint8Array): void {
    if (this.#closed || this.#closing) {
      return;
    }
    if (pcm16Frame640B.byteLength === 0) {
      return;
    }
    this.#pcmChunks.push(pcm16Frame640B.slice());
    this.#totalPcmBytes += pcm16Frame640B.byteLength;
  }

  async finalize(turnId: number): Promise<void> {
    if (this.#closed || this.#closing) {
      return;
    }

    const chunks = this.#pcmChunks;
    const totalBytes = this.#totalPcmBytes;
    this.#pcmChunks = [];
    this.#totalPcmBytes = 0;

    if (totalBytes === 0) {
      this.#events.push({
        type: "final",
        turnId,
        text: "",
        fromFinalize: true,
        usage: this.usageOf(turnId),
      });
      return;
    }

    this.abortInFlight();
    const ac = new AbortController();
    this.#inFlightAbort = ac;

    const pcmBytes = concatUint8Arrays(chunks, totalBytes);
    const wavBuffer = encodePcm16MonoWav(
      pcmBytes,
      this.#cfg.sampleRate,
      this.#cfg.channels,
    );
    const multipart = buildWhisperMultipartBody({
      wavBuffer,
      model: this.#model,
      language: this.#language,
      responseFormat: WHISPER_RESPONSE_FORMAT,
    });

    const bytesPerMs = (this.#cfg.sampleRate * this.#cfg.channels * 2) / 1000;
    const requestAudioMs = Math.round(totalBytes / bytesPerMs);
    this.#billedMsByTurn.set(
      turnId,
      (this.#billedMsByTurn.get(turnId) ?? 0) +
        Math.max(requestAudioMs, GROQ_WHISPER_MIN_BILLED_AUDIO_MS),
    );

    try {
      const response = await this.#fetchFn(this.#transcriptionsUrl, {
        method: "POST",
        dispatcher: this.#dispatcher,
        signal: ac.signal,
        headers: {
          authorization: `Bearer ${this.#apiKey}`,
          "content-type": multipart.contentType,
        },
        body: multipart.body,
      });

      if (ac.signal.aborted || this.#closed || this.#closing) {
        return;
      }

      const rawBody = await response.text().catch(() => "");
      if (ac.signal.aborted || this.#closed || this.#closing) {
        return;
      }

      if (!response.ok) {
        this.#events.push({
          type: "error",
          error: mapWhisperHttpError(response.status, rawBody),
        });
        return;
      }

      let parsed: { readonly text?: unknown };
      try {
        parsed = JSON.parse(rawBody) as { readonly text?: unknown };
      } catch (err) {
        this.#events.push({
          type: "error",
          error: new AdapterError({
            stage: "stt",
            code: "stt_error",
            message: "Malformed JSON from Groq Whisper",
            retryable: true,
            cause: err,
          }),
        });
        return;
      }

      if (typeof parsed.text !== "string") {
        this.#events.push({
          type: "error",
          error: new AdapterError({
            stage: "stt",
            code: "stt_error",
            message: "Missing text field in Groq Whisper response",
            retryable: true,
          }),
        });
        return;
      }

      this.#events.push({
        type: "final",
        turnId,
        text: parsed.text.trim(),
        fromFinalize: true,
        usage: this.usageOf(turnId),
      });
    } catch (err) {
      if (isAbortError(err, ac.signal) || this.#closed || this.#closing) {
        return;
      }
      this.#events.push({
        type: "error",
        error: new AdapterError({
          stage: "stt",
          code: "stt_error",
          message: err instanceof Error ? err.message : String(err),
          retryable: true,
          cause: err,
        }),
      });
    } finally {
      if (this.#inFlightAbort === ac) {
        this.#inFlightAbort = null;
      }
    }
  }

  async close(): Promise<void> {
    if (this.#closed || this.#closing) {
      return;
    }
    this.#closing = true;
    this.abortInFlight();
    this.#pcmChunks = [];
    this.#totalPcmBytes = 0;

    if (this.#ownsDispatcher) {
      await this.#dispatcher.destroy().catch(() => {});
    }

    this.#closed = true;
    this.#events.close();
  }

  /** Gives the billed audio of `turnId` to this time, in ms. */
  private usageOf(turnId: number): SttUsage {
    return { audioMs: this.#billedMsByTurn.get(turnId) ?? 0 };
  }

  private abortInFlight(): void {
    if (this.#inFlightAbort !== null) {
      this.#inFlightAbort.abort();
      this.#inFlightAbort = null;
    }
  }
}

/**
 * Batch Groq Whisper SttAdapter (DESIGN §4.4 provider swap proof).
 */
export class GroqWhisperSttAdapter implements SttAdapter {
  readonly name = "groq-whisper";
  readonly capabilities: SttCapabilities = { streaming: false, partials: false };

  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #model: string;
  readonly #language: string;
  readonly #dispatcher: Dispatcher | undefined;
  readonly #fetchFn: GroqWhisperFetchLike;
  readonly #prewarm: boolean;

  constructor(options: GroqWhisperSttOptions) {
    this.#apiKey = options.apiKey;
    this.#baseUrl = (options.baseUrl ?? DEFAULT_GROQ_BASE_URL).replace(
      /\/$/,
      "",
    );
    this.#model = options.model ?? DEFAULT_GROQ_WHISPER_MODEL;
    this.#language = options.language ?? DEFAULT_GROQ_WHISPER_LANGUAGE;
    this.#dispatcher = options.dispatcher;
    this.#fetchFn =
      options.fetchFn ?? (undiciFetch as unknown as GroqWhisperFetchLike);
    this.#prewarm = options.prewarm ?? false;
  }

  async open(cfg: SttSessionConfig): Promise<SttSession> {
    const ownsDispatcher = this.#dispatcher === undefined;
    const dispatcher =
      this.#dispatcher ?? new Agent(GROQ_WHISPER_AGENT_OPTIONS);

    if (this.#prewarm) {
      try {
        const res = await this.#fetchFn(`${this.#baseUrl}/models`, {
          method: "GET",
          dispatcher,
          headers: {
            authorization: `Bearer ${this.#apiKey}`,
            accept: "application/json",
          },
        });
        if (!res.ok) {
          const errBody = await res.text().catch(() => "");
          const message = extractHttpErrorMessage(res.status, errBody);
          const isAuth = res.status === 401 || res.status === 403;
          throw new AdapterError({
            stage: "stt",
            code: isAuth ? "stt_auth_error" : "stt_connect_failed",
            message,
            retryable: !isAuth,
            statusCode: res.status,
          });
        }
        await res.arrayBuffer().catch(() => {});
      } catch (err) {
        if (ownsDispatcher) {
          await dispatcher.destroy().catch(() => {});
        }
        if (err instanceof AdapterError) {
          throw err;
        }
        throw new AdapterError({
          stage: "stt",
          code: "stt_connect_failed",
          message: err instanceof Error ? err.message : String(err),
          retryable: true,
          cause: err,
        });
      }
    }

    return new GroqWhisperSttSession({
      apiKey: this.#apiKey,
      baseUrl: this.#baseUrl,
      model: this.#model,
      language: this.#language,
      cfg,
      dispatcher,
      ownsDispatcher,
      fetchFn: this.#fetchFn,
    });
  }
}
