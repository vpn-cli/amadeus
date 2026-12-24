import { parseWav } from "@amadeus/audio";
import { MIC_FRAME_BYTES } from "@amadeus/protocol";
import { Agent, Response as UndiciResponse, type RequestInit as UndiciRequestInit } from "undici";
import { describe, expect, it, vi } from "vitest";
import { AdapterError, type SttEvent } from "../types.js";
import {
  DEFAULT_GROQ_WHISPER_LANGUAGE,
  DEFAULT_GROQ_WHISPER_MODEL,
  GroqWhisperSttAdapter,
  type GroqWhisperFetchLike,
} from "./groq-whisper.js";

function makePcmFrame(fillValue: number): Uint8Array {
  const frame = new Uint8Array(MIC_FRAME_BYTES);
  const view = new DataView(frame.buffer);
  for (let i = 0; i < MIC_FRAME_BYTES / 2; i += 1) {
    view.setInt16(i * 2, fillValue, true);
  }
  return frame;
}

function parseMultipartBody(
  contentType: string,
  body: Uint8Array,
): {
  readonly fields: Record<string, string>;
  readonly file: {
    readonly filename: string;
    readonly contentType: string;
    readonly bytes: Uint8Array;
  } | null;
} {
  const match = /boundary=([^\s;]+)/.exec(contentType);
  if (!match?.[1]) {
    throw new Error(`Missing boundary in content-type: ${contentType}`);
  }
  const boundaryBytes = Buffer.from(`--${match[1]}`, "utf8");
  const buf = Buffer.from(body);
  const fields: Record<string, string> = {};
  let file: {
    readonly filename: string;
    readonly contentType: string;
    readonly bytes: Uint8Array;
  } | null = null;

  let offset = buf.indexOf(boundaryBytes);
  while (offset !== -1) {
    const partStart = offset + boundaryBytes.length;
    if (buf.subarray(partStart, partStart + 2).toString("utf8") === "--") {
      break;
    }
    const headerStart = partStart + 2; // skip \r\n
    const headerEnd = buf.indexOf("\r\n\r\n", headerStart);
    if (headerEnd === -1) {
      break;
    }
    const headersText = buf.subarray(headerStart, headerEnd).toString("utf8");
    const nextBoundary = buf.indexOf(boundaryBytes, headerEnd + 4);
    if (nextBoundary === -1) {
      break;
    }
    const contentBytes = new Uint8Array(
      buf.subarray(headerEnd + 4, nextBoundary - 2), // strip trailing \r\n
    );
    const nameMatch = /name="([^"]+)"/.exec(headersText);
    const filenameMatch = /filename="([^"]+)"/.exec(headersText);
    const typeMatch = /Content-Type:\s*([^\r\n]+)/i.exec(headersText);

    if (filenameMatch?.[1]) {
      file = {
        filename: filenameMatch[1],
        contentType: typeMatch?.[1]?.trim() ?? "",
        bytes: contentBytes,
      };
    } else if (nameMatch?.[1]) {
      fields[nameMatch[1]] = Buffer.from(contentBytes).toString("utf8");
    }

    offset = nextBoundary;
  }

  return { fields, file };
}

describe("GroqWhisperSttAdapter", () => {
  it("reports non-streaming capabilities without partials", () => {
    const adapter = new GroqWhisperSttAdapter({ apiKey: "groq-key" });
    expect(adapter.name).toBe("groq-whisper");
    expect(adapter.capabilities).toEqual({ streaming: false, partials: false });
  });

  it("buffers audio, posts 16 kHz mono PCM16 WAV multipart body, and emits one final event with no partials", async () => {
    const requests: Array<{
      readonly url: string;
      readonly init: UndiciRequestInit;
    }> = [];
    const fetchFn: GroqWhisperFetchLike = async (input, init) => {
      requests.push({ url: String(input), init: init ?? {} });
      return new UndiciResponse(
        JSON.stringify({ text: "  What is the status of order 1042?  " }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const adapter = new GroqWhisperSttAdapter({
      apiKey: "groq-test-key",
      fetchFn,
    });
    const session = await adapter.open({
      sampleRate: 16000,
      channels: 1,
      encoding: "linear16",
    });

    const received: SttEvent[] = [];
    const reader = (async () => {
      for await (const ev of session.events) {
        received.push(ev);
      }
    })();

    const f1 = makePcmFrame(1234);
    const f2 = makePcmFrame(-5678);
    session.startTurn(1);
    session.push(f1);
    session.push(f2);
    expect(received).toEqual([]); // zero partials during push

    await session.finalize(1);
    await session.close();
    await reader;

    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.url).toBe(
      "https://api.groq.com/openai/v1/audio/transcriptions",
    );
    expect(req.init.method).toBe("POST");
    expect(req.init.dispatcher).toBeInstanceOf(Agent);

    const headers = req.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer groq-test-key");

    const parsedBody = parseMultipartBody(
      headers["content-type"]!,
      req.init.body as Uint8Array,
    );
    expect(parsedBody.fields).toEqual({
      model: DEFAULT_GROQ_WHISPER_MODEL,
      language: DEFAULT_GROQ_WHISPER_LANGUAGE,
      response_format: "json",
    });
    expect(parsedBody.file).not.toBeNull();
    expect(parsedBody.file!.filename).toBe("turn.wav");
    expect(parsedBody.file!.contentType).toBe("audio/wav");

    const wavBytes = parsedBody.file!.bytes;
    expect(wavBytes.byteLength).toBe(44 + MIC_FRAME_BYTES * 2);
    const parsedWav = parseWav(wavBytes);
    expect(parsedWav.audioFormat).toBe(1);
    expect(parsedWav.format).toBe("pcm16");
    expect(parsedWav.sampleRate).toBe(16000);
    expect(parsedWav.channels).toBe(1);
    expect(parsedWav.bitsPerSample).toBe(16);
    expect(parsedWav.sampleCount).toBe(640);
    expect(parsedWav.samples[0]).toBe(1234);
    expect(parsedWav.samples[319]).toBe(1234);
    expect(parsedWav.samples[320]).toBe(-5678);
    expect(parsedWav.samples[639]).toBe(-5678);

    expect(received).toEqual([
      {
        type: "final",
        turnId: 1,
        text: "What is the status of order 1042?",
        fromFinalize: true,
        usage: { audioMs: 10000 },
      },
    ]);
  });

  it("emits empty final without calling fetch when finalize runs with zero buffered bytes", async () => {
    const fetchFn = vi.fn<GroqWhisperFetchLike>();
    const adapter = new GroqWhisperSttAdapter({
      apiKey: "groq-test-key",
      fetchFn,
    });
    const session = await adapter.open({
      sampleRate: 16000,
      channels: 1,
      encoding: "linear16",
    });

    const received: SttEvent[] = [];
    const reader = (async () => {
      for await (const ev of session.events) {
        received.push(ev);
      }
    })();

    session.startTurn(4);
    await session.finalize(4);
    await session.close();
    await reader;

    expect(fetchFn).not.toHaveBeenCalled();
    expect(received).toEqual([
      { type: "final", turnId: 4, text: "", fromFinalize: true, usage: { audioMs: 0 } },
    ]);
  });

  it("maps auth, client, rate-limit, network, and malformed JSON errors to AdapterError(stt)", async () => {
    const responses: Array<() => Promise<UndiciResponse>> = [
      async () =>
        new UndiciResponse(
          JSON.stringify({ error: { message: "Invalid API key" } }),
          { status: 401 },
        ),
      async () =>
        new UndiciResponse(
          JSON.stringify({ error: { message: "File too large" } }),
          { status: 413 },
        ),
      async () =>
        new UndiciResponse(
          JSON.stringify({ error: { message: "Rate limit reached" } }),
          { status: 429 },
        ),
      async () => new UndiciResponse("not-json", { status: 200 }),
      async () => {
        throw new Error("socket hang up");
      },
    ];

    const adapter = new GroqWhisperSttAdapter({
      apiKey: "groq-key",
      fetchFn: async () => {
        const next = responses.shift();
        if (!next) {
          throw new Error("unexpected fetch");
        }
        return next();
      },
    });
    const session = await adapter.open({
      sampleRate: 16000,
      channels: 1,
      encoding: "linear16",
    });

    const received: SttEvent[] = [];
    const reader = (async () => {
      for await (const ev of session.events) {
        received.push(ev);
      }
    })();

    for (let turnId = 1; turnId <= 5; turnId += 1) {
      session.startTurn(turnId);
      session.push(makePcmFrame(100));
      await session.finalize(turnId);
    }

    await session.close();
    await reader;

    expect(received).toHaveLength(5);
    expect(received.every((ev) => ev.type === "error")).toBe(true);

    const errs = received.map((ev) => {
      if (ev.type !== "error") {
        throw new Error("expected error");
      }
      return ev.error;
    });

    expect(errs[0]).toMatchObject({
      stage: "stt",
      code: "stt_auth_error",
      message: "Invalid API key",
      retryable: false,
      statusCode: 401,
    });
    expect(errs[1]).toMatchObject({
      stage: "stt",
      code: "stt_error",
      message: "File too large",
      retryable: false,
      statusCode: 413,
    });
    expect(errs[2]).toMatchObject({
      stage: "stt",
      code: "stt_error",
      message: "Rate limit reached",
      retryable: true,
      statusCode: 429,
    });
    expect(errs[3]).toMatchObject({
      stage: "stt",
      code: "stt_error",
      message: "Malformed JSON from Groq Whisper",
      retryable: true,
    });
    expect(errs[4]).toMatchObject({
      stage: "stt",
      code: "stt_error",
      message: "socket hang up",
      retryable: true,
    });
  });

  it("aborts in-flight fetch on startTurn() of a new turn and remains usable", async () => {
    const seenSignals: AbortSignal[] = [];
    let callCount = 0;

    const fetchFn: GroqWhisperFetchLike = async (_input, init) => {
      callCount += 1;
      const signal = init?.signal as AbortSignal;
      seenSignals.push(signal);

      if (callCount === 1) {
        return new Promise<UndiciResponse>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            },
            { once: true },
          );
        });
      }

      return new UndiciResponse(JSON.stringify({ text: "Turn two text" }), {
        status: 200,
      });
    };

    const adapter = new GroqWhisperSttAdapter({
      apiKey: "groq-key",
      fetchFn,
    });
    const session = await adapter.open({
      sampleRate: 16000,
      channels: 1,
      encoding: "linear16",
    });

    const received: SttEvent[] = [];
    const reader = (async () => {
      for await (const ev of session.events) {
        received.push(ev);
      }
    })();

    session.startTurn(1);
    session.push(makePcmFrame(50));
    const finalizeTurn1 = session.finalize(1);
    await vi.waitFor(() => expect(seenSignals).toHaveLength(1));

    // New turn aborts turn 1's in-flight request
    session.startTurn(2);
    expect(seenSignals[0]!.aborted).toBe(true);
    await finalizeTurn1;

    session.push(makePcmFrame(60));
    await session.finalize(2);
    await session.close();
    await reader;

    expect(received).toEqual([
      {
        type: "final",
        turnId: 2,
        text: "Turn two text",
        fromFinalize: true,
        usage: { audioMs: 10000 },
      },
    ]);
  });

  it("aborts in-flight fetch on close() without emitting final or error", async () => {
    let capturedSignal: AbortSignal | undefined;
    const sharedAgent = new Agent({ allowH2: false });

    const fetchFn: GroqWhisperFetchLike = async (_input, init) => {
      capturedSignal = init?.signal as AbortSignal;
      return new Promise<UndiciResponse>((_resolve, reject) => {
        capturedSignal!.addEventListener(
          "abort",
          () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          },
          { once: true },
        );
      });
    };

    const adapter = new GroqWhisperSttAdapter({
      apiKey: "groq-key",
      dispatcher: sharedAgent,
      fetchFn,
    });
    const session = await adapter.open({
      sampleRate: 16000,
      channels: 1,
      encoding: "linear16",
    });

    const received: SttEvent[] = [];
    const reader = (async () => {
      for await (const ev of session.events) {
        received.push(ev);
      }
    })();

    session.startTurn(1);
    session.push(makePcmFrame(80));
    const finalizePromise = session.finalize(1);
    await vi.waitFor(() => expect(capturedSignal).toBeDefined());

    await session.close();
    await finalizePromise;
    await reader;

    expect(capturedSignal!.aborted).toBe(true);
    expect(received).toEqual([]);
    // Shared dispatcher must remain open for other callers
    expect(sharedAgent.closed).toBe(false);
    await sharedAgent.close();
  });

  it("prewarms the shared agent on open() when prewarm is enabled and maps prewarm errors", async () => {
    const requests: Array<{ url: string; method?: string }> = [];
    const okAdapter = new GroqWhisperSttAdapter({
      apiKey: "groq-key",
      prewarm: true,
      fetchFn: async (input, init) => {
        requests.push({
          url: String(input),
          ...(init?.method !== undefined ? { method: init.method } : {}),
        });
        return new UndiciResponse(JSON.stringify({ data: [] }), { status: 200 });
      },
    });
    const session = await okAdapter.open({
      sampleRate: 16000,
      channels: 1,
      encoding: "linear16",
    });
    expect(requests).toEqual([
      { url: "https://api.groq.com/openai/v1/models", method: "GET" },
    ]);
    await session.close();

    const authFailAdapter = new GroqWhisperSttAdapter({
      apiKey: "bad-key",
      prewarm: true,
      fetchFn: async () =>
        new UndiciResponse(
          JSON.stringify({ error: { message: "Invalid key" } }),
          { status: 401 },
        ),
    });
    await expect(
      authFailAdapter.open({
        sampleRate: 16000,
        channels: 1,
        encoding: "linear16",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof AdapterError &&
        err.stage === "stt" &&
        err.code === "stt_auth_error" &&
        err.retryable === false,
    );

    const netFailAdapter = new GroqWhisperSttAdapter({
      apiKey: "groq-key",
      prewarm: true,
      fetchFn: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    await expect(
      netFailAdapter.open({
        sampleRate: 16000,
        channels: 1,
        encoding: "linear16",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof AdapterError &&
        err.stage === "stt" &&
        err.code === "stt_connect_failed" &&
        err.retryable === true,
    );
  });

  describe("usage.audioMs", () => {
    async function openSession(fetchFn: GroqWhisperFetchLike): Promise<{
      readonly session: Awaited<ReturnType<GroqWhisperSttAdapter["open"]>>;
      readonly received: SttEvent[];
      readonly reader: Promise<void>;
    }> {
      const adapter = new GroqWhisperSttAdapter({ apiKey: "groq-test-key", fetchFn });
      const session = await adapter.open({
        sampleRate: 16000,
        channels: 1,
        encoding: "linear16",
      });
      const received: SttEvent[] = [];
      const reader = (async () => {
        for await (const ev of session.events) {
          received.push(ev);
        }
      })();
      return { session, received, reader };
    }

    function okResponse(text: string): UndiciResponse {
      return new UndiciResponse(JSON.stringify({ text }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    it("bills the audio length of a request that is longer than the 10 s minimum", async () => {
      const fetchFn = vi.fn<GroqWhisperFetchLike>(async () => okResponse("long"));
      const { session, received, reader } = await openSession(fetchFn);

      session.startTurn(1);
      for (let i = 0; i < 600; i += 1) {
        session.push(makePcmFrame(10)); // 600 x 640 B = 384000 B = 12000 ms
      }
      await session.finalize(1);
      await session.close();
      await reader;

      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(received).toEqual([
        {
          type: "final",
          turnId: 1,
          text: "long",
          fromFinalize: true,
          usage: { audioMs: 12000 },
        },
      ]);
    });

    it("adds the billed audio of each request of one turn id, and a finalize with no audio sends no request", async () => {
      const texts = ["one", "two"];
      const fetchFn = vi.fn<GroqWhisperFetchLike>(async () =>
        okResponse(texts.shift() ?? "unexpected"),
      );
      const { session, received, reader } = await openSession(fetchFn);

      session.startTurn(1);
      session.push(makePcmFrame(10)); // 20 ms, billed as 10000 ms
      await session.finalize(1);
      session.push(makePcmFrame(20)); // 20 ms more, billed as 10000 ms
      await session.finalize(1);
      await session.finalize(1); // no audio: no request, the total so far
      await session.close();
      await reader;

      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(received).toEqual([
        { type: "final", turnId: 1, text: "one", fromFinalize: true, usage: { audioMs: 10000 } },
        { type: "final", turnId: 1, text: "two", fromFinalize: true, usage: { audioMs: 20000 } },
        { type: "final", turnId: 1, text: "", fromFinalize: true, usage: { audioMs: 20000 } },
      ]);
    });

    it("keeps a failed request in the billed total of the turn id", async () => {
      const responses = [
        () =>
          new UndiciResponse(JSON.stringify({ error: { message: "Server error" } }), {
            status: 500,
          }),
        () => okResponse("second try"),
      ];
      const fetchFn = vi.fn<GroqWhisperFetchLike>(async () => {
        const next = responses.shift();
        if (!next) {
          throw new Error("unexpected fetch");
        }
        return next();
      });
      const { session, received, reader } = await openSession(fetchFn);

      session.startTurn(1);
      session.push(makePcmFrame(10));
      await session.finalize(1);
      session.push(makePcmFrame(20));
      await session.finalize(1);
      await session.close();
      await reader;

      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(received).toHaveLength(2);
      expect(received[0]).toMatchObject({
        type: "error",
        error: { stage: "stt", code: "stt_error", retryable: true, statusCode: 500 },
      });
      expect(received[0]).not.toHaveProperty("usage");
      expect(received[1]).toEqual({
        type: "final",
        turnId: 1,
        text: "second try",
        fromFinalize: true,
        usage: { audioMs: 20000 },
      });
    });
  });
});
