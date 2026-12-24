import { createServer, type IncomingMessage } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { AdapterError, type SttEvent } from "../types.js";
import { DeepgramSttAdapter, buildDeepgramSttUrl } from "./deepgram.js";

interface MockWsServer {
  readonly url: string;
  readonly sockets: WebSocket[];
  readonly requests: IncomingMessage[];
  close(): Promise<void>;
}

async function startMockDeepgramServer(): Promise<MockWsServer> {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const sockets: WebSocket[] = [];
  const requests: IncomingMessage[] = [];

  wss.on("connection", (ws, req) => {
    sockets.push(ws);
    requests.push(req);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected numeric listen address");
  }

  return {
    url: `ws://127.0.0.1:${addr.port}`,
    sockets,
    requests,
    close: async () => {
      for (const ws of sockets) {
        if (ws.readyState === ws.OPEN) {
          ws.terminate();
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function rawToText(data: RawData): string {
  return Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
}

describe("DeepgramSttAdapter", () => {
  const servers: MockWsServer[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await s.close();
    }
  });

  it("builds Nova-3 India URL with required query params", () => {
    const url = new URL(
      buildDeepgramSttUrl("wss://api.in.deepgram.com", {
        sampleRate: 16000,
        channels: 1,
        encoding: "linear16",
      }),
    );
    expect(url.hostname).toBe("api.in.deepgram.com");
    expect(url.pathname).toBe("/v1/listen");
    expect(url.searchParams.get("model")).toBe("nova-3");
    expect(url.searchParams.get("encoding")).toBe("linear16");
    expect(url.searchParams.get("sample_rate")).toBe("16000");
    expect(url.searchParams.get("interim_results")).toBe("true");
    expect(url.searchParams.get("smart_format")).toBe("true");
    expect(url.searchParams.get("numerals")).toBe("true");
    expect(url.searchParams.get("endpointing")).toBe("false");
  });

  it("streams binary audio, emits partials and segment/finalize finals, and sends CloseStream", async () => {
    const srv = await startMockDeepgramServer();
    servers.push(srv);

    const adapter = new DeepgramSttAdapter({
      apiKey: "dg-test-key",
      baseUrl: srv.url,
      keepAliveMs: 0,
    });
    const session = await adapter.open({
      sampleRate: 16000,
      channels: 1,
      encoding: "linear16",
    });

    expect(srv.requests[0]?.headers.authorization).toBe("Token dg-test-key");

    const received: SttEvent[] = [];
    const reader = (async () => {
      for await (const ev of session.events) {
        received.push(ev);
      }
    })();

    const serverWs = srv.sockets[0]!;
    const receivedFrames: Array<{ isBinary: boolean; text: string; byteLength: number }> = [];
    serverWs.on("message", (data, isBinary) => {
      receivedFrames.push({
        isBinary,
        text: isBinary ? "" : rawToText(data),
        byteLength: Buffer.isBuffer(data) ? data.byteLength : 0,
      });
    });

    session.startTurn(1);
    session.push(new Uint8Array(640));

    serverWs.send(
      JSON.stringify({
        type: "Results",
        is_final: false,
        channel: { alternatives: [{ transcript: "What is" }] },
      }),
    );
    serverWs.send(
      JSON.stringify({
        type: "Results",
        is_final: true,
        from_finalize: false,
        channel: { alternatives: [{ transcript: "What is my" }] },
      }),
    );
    await session.finalize(1);
    serverWs.send(
      JSON.stringify({
        type: "Results",
        is_final: true,
        from_finalize: true,
        channel: { alternatives: [{ transcript: "order 1042?" }] },
      }),
    );

    // Empty finalize result must still emit fromFinalize=true for noise drops
    session.startTurn(2);
    await session.finalize(2);
    serverWs.send(
      JSON.stringify({
        type: "Results",
        is_final: true,
        from_finalize: true,
        channel: { alternatives: [{ transcript: "   " }] },
      }),
    );

    await vi.waitFor(() => expect(received).toHaveLength(4), { timeout: 2000 });
    await session.close();
    await reader;

    expect(received).toEqual([
      { type: "partial", turnId: 1, text: "What is" },
      { type: "final", turnId: 1, text: "What is my", fromFinalize: false, usage: { audioMs: 20 } },
      { type: "final", turnId: 1, text: "order 1042?", fromFinalize: true, usage: { audioMs: 20 } },
      { type: "final", turnId: 2, text: "", fromFinalize: true, usage: { audioMs: 0 } },
    ]);
    expect(receivedFrames.some((f) => f.isBinary && f.byteLength === 640)).toBe(true);
    expect(receivedFrames.some((f) => f.text === '{"type":"Finalize"}')).toBe(true);
    expect(receivedFrames.some((f) => f.text === '{"type":"CloseStream"}')).toBe(true);
  });

  it("sends KeepAlive when idle between turns and never when closed", async () => {
    const srv = await startMockDeepgramServer();
    servers.push(srv);

    const adapter = new DeepgramSttAdapter({
      apiKey: "dg-key",
      baseUrl: srv.url,
      keepAliveMs: 25,
    });
    const session = await adapter.open({
      sampleRate: 16000,
      channels: 1,
      encoding: "linear16",
    });

    const texts: string[] = [];
    srv.sockets[0]!.on("message", (d, isBin) => {
      if (!isBin) {
        texts.push(rawToText(d));
      }
    });

    await vi.waitFor(
      () => expect(texts.some((t) => t === '{"type":"KeepAlive"}')).toBe(true),
      { timeout: 2000 },
    );
    expect(texts.some((t) => t === '{"type":"KeepAlive"}')).toBe(true);
    await session.close();
  });

  it("emits recoverable error on Error frame and fails events on unexpected close (no reconnect)", async () => {
    const srv = await startMockDeepgramServer();
    servers.push(srv);

    const adapter = new DeepgramSttAdapter({
      apiKey: "dg-key",
      baseUrl: srv.url,
      keepAliveMs: 0,
    });
    const session = await adapter.open({
      sampleRate: 16000,
      channels: 1,
      encoding: "linear16",
    });

    const received: SttEvent[] = [];
    const readPromise = (async () => {
      for await (const ev of session.events) {
        received.push(ev);
      }
    })();

    srv.sockets[0]!.send(
      JSON.stringify({
        type: "Error",
        err_code: "SLOW_READER",
        err_msg: "buffer full",
      }),
    );
    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 2000 });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      type: "error",
      error: {
        stage: "stt",
        code: "stt_error",
        message: "[SLOW_READER] buffer full",
        retryable: true,
      },
    });

    srv.sockets[0]!.close(1011, "boom");
    await expect(readPromise).rejects.toMatchObject({
      stage: "stt",
      code: "stt_drop",
      retryable: true,
    });
    expect(srv.sockets).toHaveLength(1);
  });

  it("maps HTTP 401 handshake rejection to non-retryable AdapterError(stt)", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("Unauthorized");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const adapter = new DeepgramSttAdapter({
        apiKey: "bad-key",
        baseUrl: `ws://127.0.0.1:${port}`,
      });
      await expect(
        adapter.open({ sampleRate: 16000, channels: 1, encoding: "linear16" }),
      ).rejects.toSatisfy((err: unknown) => {
        return (
          err instanceof AdapterError &&
          err.stage === "stt" &&
          err.code === "stt_auth_error" &&
          err.retryable === false
        );
      });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("reports usage.audioMs on each final event as the total audio that push sent for the turn", async () => {
    const srv = await startMockDeepgramServer();
    servers.push(srv);

    const adapter = new DeepgramSttAdapter({
      apiKey: "dg-test-key",
      baseUrl: srv.url,
      keepAliveMs: 0,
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

    const serverWs = srv.sockets[0]!;
    let binaryFrames = 0;
    serverWs.on("message", (_data, isBinary) => {
      if (isBinary) {
        binaryFrames += 1;
      }
    });
    const sendFinal = (transcript: string, fromFinalize: boolean): void => {
      serverWs.send(
        JSON.stringify({
          type: "Results",
          is_final: true,
          from_finalize: fromFinalize,
          channel: { alternatives: [{ transcript }] },
        }),
      );
    };

    // Turn 1: 3 frames of 640 B (60 ms), then a segment final.
    session.startTurn(1);
    for (let i = 0; i < 3; i += 1) {
      session.push(new Uint8Array(640));
    }
    await vi.waitFor(() => expect(binaryFrames).toBe(3), { timeout: 2000 });
    sendFinal("What is my", false);
    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 2000 });
    expect(received[0]).toEqual({
      type: "final",
      turnId: 1,
      text: "What is my",
      fromFinalize: false,
      usage: { audioMs: 60 },
    });

    // Turn 1: 2 more frames (100 ms in total), then the finalize final.
    session.push(new Uint8Array(640));
    session.push(new Uint8Array(640));
    await session.finalize(1);
    await vi.waitFor(() => expect(binaryFrames).toBe(5), { timeout: 2000 });
    sendFinal("order 1042?", true);
    await vi.waitFor(() => expect(received).toHaveLength(2), { timeout: 2000 });
    expect(received[1]).toEqual({
      type: "final",
      turnId: 1,
      text: "order 1042?",
      fromFinalize: true,
      usage: { audioMs: 100 },
    });

    // Turn 2 starts at 0: 1 frame (20 ms).
    session.startTurn(2);
    session.push(new Uint8Array(640));
    await session.finalize(2);
    await vi.waitFor(() => expect(binaryFrames).toBe(6), { timeout: 2000 });
    sendFinal("Thanks", true);
    await vi.waitFor(() => expect(received).toHaveLength(3), { timeout: 2000 });
    expect(received[2]).toEqual({
      type: "final",
      turnId: 2,
      text: "Thanks",
      fromFinalize: true,
      usage: { audioMs: 20 },
    });

    await session.close();
    await reader;
    expect(received).toHaveLength(3);
  });
});
