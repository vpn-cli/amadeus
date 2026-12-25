import { createServer, type IncomingMessage } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { AdapterError, type TtsAudioChunk } from "../types.js";
import {
  DeepgramTtsAdapter,
  DeepgramTtsSession,
  buildDeepgramTtsUrl,
} from "./deepgram.js";

interface MockTtsServer {
  readonly url: string;
  readonly sockets: WebSocket[];
  readonly requests: IncomingMessage[];
  close(): Promise<void>;
}

async function startMockTtsServer(): Promise<MockTtsServer> {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const sockets: WebSocket[] = [];
  const requests: IncomingMessage[] = [];

  wss.on("connection", (ws, req) => {
    sockets.push(ws);
    requests.push(req);
  });

  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected numeric listen address");
  }

  return {
    url: `ws://127.0.0.1:${addr.port}/v1/speak`,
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

/** A 960 B PCM chunk with each byte set to `fill`, so that a test can name the chunk. */
function pcmFilled(fill: number): Uint8Array {
  return new Uint8Array(960).fill(fill);
}

/** "audio:<first byte>" for an audio chunk, "flushed" for a flushed chunk. */
function chunkLabel(chunk: TtsAudioChunk): string {
  return chunk.type === "audio" ? `audio:${chunk.pcm24k?.[0]}` : "flushed";
}

const DEFAULT_TTS_CFG = {
  sampleRate: 24000 as const,
  channels: 1 as const,
  encoding: "linear16" as const,
};

describe("DeepgramTtsAdapter", () => {
  const servers: MockTtsServer[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await s.close();
    }
  });

  it("builds Aura-2 India URL with required 24 kHz linear16 params", () => {
    const url = new URL(buildDeepgramTtsUrl(DEFAULT_TTS_CFG));
    expect(url.origin).toBe("wss://api.in.deepgram.com");
    expect(url.pathname).toBe("/v1/speak");
    expect(url.searchParams.get("model")).toBe("aura-2-phoebe-en");
    expect(url.searchParams.get("encoding")).toBe("linear16");
    expect(url.searchParams.get("sample_rate")).toBe("24000");
  });

  it("flushes sentence 1 immediately, streams tail, and ends with one final Flush", async () => {
    const srv = await startMockTtsServer();
    servers.push(srv);

    const adapter = new DeepgramTtsAdapter({
      apiKey: "dg-secret",
      baseUrl: srv.url,
      pingIntervalMs: 0,
    });
    const session = await adapter.open(DEFAULT_TTS_CFG);
    const serverWs = srv.sockets[0]!;
    expect(srv.requests[0]!.headers.authorization).toBe("Token dg-secret");

    const receivedTexts: string[] = [];
    serverWs.on("message", (data, isBinary) => {
      if (!isBinary) {
        receivedTexts.push(rawToText(data));
      }
    });

    const turn = session.startTurn(1, new AbortController().signal);
    const chunks: TtsAudioChunk[] = [];
    const reader = (async () => {
      for await (const c of turn.audio) {
        chunks.push(c);
      }
    })();

    turn.push("First sentence.");
    turn.push("Second sentence.");
    turn.end();

    await vi.waitFor(() => expect(receivedTexts).toHaveLength(4), {
      timeout: 2000,
    });
    serverWs.send(new Uint8Array(960), { binary: true });
    serverWs.send(JSON.stringify({ type: "Flushed", sequence_id: 1 }));
    serverWs.send(new Uint8Array(480), { binary: true });
    serverWs.send(JSON.stringify({ type: "Flushed", sequence_id: 2 }));

    await reader;
    await session.close();

    expect(receivedTexts).toEqual([
      '{"type":"Speak","text":"First sentence."}',
      '{"type":"Flush"}',
      '{"type":"Speak","text":"Second sentence."}',
      '{"type":"Flush"}',
      '{"type":"Close"}',
    ]);
    expect(chunks.map((c) => c.type)).toEqual([
      "audio",
      "flushed",
      "audio",
      "flushed",
    ]);
  });

  it("sends Clear on abort, discards stale pre-Cleared audio, and keeps socket open", async () => {
    const srv = await startMockTtsServer();
    servers.push(srv);

    const adapter = new DeepgramTtsAdapter({
      apiKey: "dg-secret",
      baseUrl: srv.url,
      pingIntervalMs: 0,
    });
    const session = await adapter.open(DEFAULT_TTS_CFG);
    const serverWs = srv.sockets[0]!;

    const receivedTexts: string[] = [];
    serverWs.on("message", (data, isBinary) => {
      if (!isBinary) {
        receivedTexts.push(rawToText(data));
      }
    });

    const ac1 = new AbortController();
    const turn1 = session.startTurn(1, ac1.signal);
    turn1.push("Interrupted reply.");
    ac1.abort();

    // Send stale audio + Flushed BEFORE Cleared, then Cleared
    serverWs.send(new Uint8Array(480), { binary: true });
    serverWs.send(JSON.stringify({ type: "Flushed", sequence_id: 1 }));
    serverWs.send(JSON.stringify({ type: "Cleared", sequence_id: 1 }));
    await new Promise((r) => setTimeout(r, 30));

    // New turn on the same open socket succeeds without stale bytes
    const turn2 = session.startTurn(2, new AbortController().signal);
    const turn2Chunks: TtsAudioChunk[] = [];
    const reader2 = (async () => {
      for await (const c of turn2.audio) {
        turn2Chunks.push(c);
      }
    })();

    turn2.push("Fresh turn.");
    turn2.end();
    await vi.waitFor(
      () => expect(receivedTexts).toContain('{"type":"Speak","text":"Fresh turn."}'),
      { timeout: 2000 },
    );
    serverWs.send(new Uint8Array(640), { binary: true });
    serverWs.send(JSON.stringify({ type: "Flushed", sequence_id: 2 }));
    await reader2;
    await session.close();

    expect(receivedTexts).toContain('{"type":"Clear"}');
    expect(turn2Chunks).toHaveLength(2);
    expect(turn2Chunks[0]?.pcm24k?.byteLength).toBe(640);
  });

  it("gives each turn its own audio and Flushed when the reply turn starts before the Flushed of the lead-in turn", async () => {
    const srv = await startMockTtsServer();
    servers.push(srv);

    const adapter = new DeepgramTtsAdapter({
      apiKey: "dg-secret",
      baseUrl: srv.url,
      pingIntervalMs: 0,
    });
    const session = await adapter.open(DEFAULT_TTS_CFG);
    const serverWs = srv.sockets[0]!;

    const receivedTexts: string[] = [];
    serverWs.on("message", (data, isBinary) => {
      if (!isBinary) {
        receivedTexts.push(rawToText(data));
      }
    });

    // Turn A is the lead-in of a tool turn: runAckTts pushes 1 sentence and ends the turn.
    const turnA = session.startTurn(1, new AbortController().signal);
    const chunksA: string[] = [];
    const readerA = (async () => {
      for await (const c of turnA.audio) {
        chunksA.push(chunkLabel(c));
      }
    })();
    turnA.push("Let me look that up for you.");
    turnA.end();
    await vi.waitFor(() => expect(receivedTexts).toHaveLength(2), { timeout: 2000 });
    serverWs.send(pcmFilled(1), { binary: true });
    await vi.waitFor(() => expect(chunksA).toEqual(["audio:1"]), { timeout: 2000 });

    // Turn B is the reply after the tool result. It starts before the Flushed of turn A.
    const turnB = session.startTurn(1, new AbortController().signal);
    const chunksB: string[] = [];
    let turnBDone = false;
    const readerB = (async () => {
      for await (const c of turnB.audio) {
        chunksB.push(chunkLabel(c));
      }
      turnBDone = true;
    })();
    turnB.push("Sure thing.");
    turnB.push("You can return a product within 10 days of delivery.");
    turnB.end();
    await vi.waitFor(() => expect(receivedTexts).toHaveLength(6), { timeout: 2000 });

    // Deepgram answers in the order of the requests: the rest of turn A, then turn B.
    serverWs.send(pcmFilled(2), { binary: true });
    serverWs.send(JSON.stringify({ type: "Flushed", sequence_id: 1 }));
    serverWs.send(pcmFilled(3), { binary: true });
    serverWs.send(JSON.stringify({ type: "Flushed", sequence_id: 2 }));
    serverWs.send(pcmFilled(4), { binary: true });
    serverWs.send(pcmFilled(5), { binary: true });
    await vi.waitFor(
      () => expect(chunksB).toEqual(["audio:3", "flushed", "audio:4", "audio:5"]),
      { timeout: 2000 },
    );
    expect(turnBDone).toBe(false);

    serverWs.send(JSON.stringify({ type: "Flushed", sequence_id: 3 }));
    await readerA;
    await readerB;
    await session.close();

    expect(receivedTexts).toEqual([
      '{"type":"Speak","text":"Let me look that up for you."}',
      '{"type":"Flush"}',
      '{"type":"Speak","text":"Sure thing."}',
      '{"type":"Flush"}',
      '{"type":"Speak","text":"You can return a product within 10 days of delivery."}',
      '{"type":"Flush"}',
      '{"type":"Close"}',
    ]);
    expect(chunksA).toEqual(["audio:1", "audio:2", "flushed"]);
    expect(chunksB).toEqual(["audio:3", "flushed", "audio:4", "audio:5", "flushed"]);
  });

  it.each(["lead-in turn first", "reply turn first"])(
    "sends 1 Clear and drops the audio of both turns when a barge-in aborts a draining lead-in turn and the reply turn (%s)",
    async (order) => {
      const srv = await startMockTtsServer();
      servers.push(srv);

      const adapter = new DeepgramTtsAdapter({
        apiKey: "dg-secret",
        baseUrl: srv.url,
        pingIntervalMs: 0,
      });
      const session = await adapter.open(DEFAULT_TTS_CFG);
      const serverWs = srv.sockets[0]!;

      const receivedTexts: string[] = [];
      serverWs.on("message", (data, isBinary) => {
        if (!isBinary) {
          receivedTexts.push(rawToText(data));
        }
      });

      const acA = new AbortController();
      const turnA = session.startTurn(1, acA.signal);
      const chunksA: string[] = [];
      const readerA = (async () => {
        for await (const c of turnA.audio) {
          chunksA.push(chunkLabel(c));
        }
      })();
      turnA.push("Let me look that up for you.");
      turnA.end();

      const acB = new AbortController();
      const turnB = session.startTurn(1, acB.signal);
      const chunksB: string[] = [];
      const readerB = (async () => {
        for await (const c of turnB.audio) {
          chunksB.push(chunkLabel(c));
        }
      })();
      turnB.push("Sure thing.");
      turnB.end();
      await vi.waitFor(() => expect(receivedTexts).toHaveLength(4), { timeout: 2000 });

      if (order === "lead-in turn first") {
        acA.abort();
        acB.abort();
      } else {
        acB.abort();
        acA.abort();
      }
      await readerA;
      await readerB;

      // Stale audio and Flushed events before Cleared go to no turn.
      serverWs.send(pcmFilled(1), { binary: true });
      serverWs.send(JSON.stringify({ type: "Flushed", sequence_id: 1 }));
      serverWs.send(pcmFilled(2), { binary: true });
      serverWs.send(JSON.stringify({ type: "Flushed", sequence_id: 2 }));
      serverWs.send(JSON.stringify({ type: "Cleared", sequence_id: 2 }));
      await new Promise((r) => setTimeout(r, 30));

      const turnC = session.startTurn(2, new AbortController().signal);
      const chunksC: string[] = [];
      const readerC = (async () => {
        for await (const c of turnC.audio) {
          chunksC.push(chunkLabel(c));
        }
      })();
      turnC.push("Fresh turn.");
      turnC.end();
      await vi.waitFor(
        () => expect(receivedTexts).toContain('{"type":"Speak","text":"Fresh turn."}'),
        { timeout: 2000 },
      );
      serverWs.send(pcmFilled(3), { binary: true });
      serverWs.send(JSON.stringify({ type: "Flushed", sequence_id: 3 }));
      await readerC;
      await session.close();

      expect(receivedTexts.filter((m) => m === '{"type":"Clear"}')).toHaveLength(1);
      expect(chunksA).toEqual([]);
      expect(chunksB).toEqual([]);
      expect(chunksC).toEqual(["audio:3", "flushed"]);
    },
  );

  it("sends WS ping frames and never sends KeepAlive text", async () => {
    const srv = await startMockTtsServer();
    servers.push(srv);

    const adapter = new DeepgramTtsAdapter({
      apiKey: "dg-secret",
      baseUrl: srv.url,
      pingIntervalMs: 35,
    });
    const session = await adapter.open(DEFAULT_TTS_CFG);
    const serverWs = srv.sockets[0]!;

    let pingCount = 0;
    const textMessages: string[] = [];
    serverWs.on("ping", () => {
      pingCount += 1;
    });
    serverWs.on("message", (data, isBinary) => {
      if (!isBinary) {
        textMessages.push(rawToText(data));
      }
    });

    session.ping?.();
    await vi.waitFor(() => expect(pingCount).toBeGreaterThanOrEqual(2), {
      timeout: 2000,
    });
    await session.close();

    expect(pingCount).toBeGreaterThanOrEqual(2);
    expect(textMessages.some((m) => m.includes("KeepAlive"))).toBe(false);
  });

  it("degrades Sentence 1 Flush for 60 s on Flush Warning and invokes onFlushWarning", async () => {
    const srv = await startMockTtsServer();
    servers.push(srv);

    let nowMs = 1_000_000;
    const warnings: Array<{ at: number; code: string }> = [];
    const adapter = new DeepgramTtsAdapter({
      apiKey: "dg-secret",
      baseUrl: srv.url,
      pingIntervalMs: 0,
      now: () => nowMs,
      onFlushWarning: (at, info) => warnings.push({ at, code: info.code }),
    });
    const session = await adapter.open(DEFAULT_TTS_CFG);
    const serverWs = srv.sockets[0]!;

    const sent: string[] = [];
    serverWs.on("message", (data, isBinary) => {
      if (!isBinary) {
        sent.push(rawToText(data));
      }
    });

    // Server sends Flush-limit Warning
    serverWs.send(
      JSON.stringify({
        type: "Warning",
        code: "WARN-FLUSH",
        description: "Too many Flush messages in 60s window",
      }),
    );
    await vi.waitFor(() => expect(warnings).toHaveLength(1), { timeout: 2000 });

    // Turn inside 60s degraded window sends 1 Flush only (at end())
    const t1 = session.startTurn(1, new AbortController().signal);
    const r1 = (async () => {
      for await (const c of t1.audio) {
        void c;
      }
    })();
    t1.push("One.");
    t1.push("Two.");
    t1.end();
    await vi.waitFor(() => expect(sent).toContain('{"type":"Flush"}'), {
      timeout: 2000,
    });
    serverWs.send(JSON.stringify({ type: "Flushed", sequence_id: 1 }));
    await r1;

    expect(sent.filter((m) => m === '{"type":"Flush"}')).toHaveLength(1);
    expect(warnings).toEqual([{ at: 1_000_000, code: "WARN-FLUSH" }]);

    // After 60 s, early Flush is re-enabled
    sent.length = 0;
    nowMs += 61_000;
    const t2 = session.startTurn(2, new AbortController().signal);
    const r2 = (async () => {
      for await (const c of t2.audio) {
        void c;
      }
    })();
    t2.push("Three.");
    t2.push("Four.");
    t2.end();
    await vi.waitFor(
      () =>
        expect(sent.filter((m) => m === '{"type":"Flush"}')).toHaveLength(2),
      { timeout: 2000 },
    );
    serverWs.send(JSON.stringify({ type: "Flushed", sequence_id: 2 }));
    serverWs.send(JSON.stringify({ type: "Flushed", sequence_id: 3 }));
    await r2;
    await session.close();

    expect(sent.filter((m) => m === '{"type":"Flush"}')).toHaveLength(2);
  });

  it("fails active turn with retryable AdapterError(tts) on unexpected close and non-retryable on 401", async () => {
    const srv = await startMockTtsServer();
    servers.push(srv);

    const adapter = new DeepgramTtsAdapter({
      apiKey: "dg-secret",
      baseUrl: srv.url,
      pingIntervalMs: 0,
    });
    const session = await adapter.open(DEFAULT_TTS_CFG);
    const serverWs = srv.sockets[0]!;

    const turn = session.startTurn(1, new AbortController().signal);
    turn.push("Hello.");

    setTimeout(() => serverWs.close(1008, "unexpected"), 20);

    try {
      for await (const c of turn.audio) {
        void c;
      }
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(AdapterError);
      expect((err as AdapterError).stage).toBe("tts");
      expect((err as AdapterError).code).toBe("tts_drop");
      expect((err as AdapterError).retryable).toBe(true);
    }

    // Also verify HTTP 401 handshake rejection -> non-retryable AdapterError("tts")
    const authServer = createServer((_req, res) => {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("Unauthorized");
    });
    await new Promise<void>((r) => authServer.listen(0, "127.0.0.1", () => r()));
    const addr = authServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const badAdapter = new DeepgramTtsAdapter({
        apiKey: "bad-key",
        baseUrl: `ws://127.0.0.1:${port}/v1/speak`,
      });
      await badAdapter.open(DEFAULT_TTS_CFG);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(AdapterError);
      expect((err as AdapterError).stage).toBe("tts");
      expect((err as AdapterError).retryable).toBe(false);
    } finally {
      await new Promise<void>((r) => authServer.close(() => r()));
    }
  });

  it("sends a WS ping every 20 s by default when idle", async () => {
    vi.useFakeTimers();
    try {
      const listeners = new Map<string, (...args: unknown[]) => void>();
      let pingCalls = 0;
      const fakeWs = {
        readyState: 1, // WebSocket.OPEN
        on: (ev: string, fn: (...args: unknown[]) => void) => {
          listeners.set(ev, fn);
        },
        once: (ev: string, fn: (...args: unknown[]) => void) => {
          listeners.set(ev, fn);
        },
        ping: () => {
          pingCalls += 1;
        },
        send: (_data: string, cb?: () => void) => cb?.(),
        close: () => {
          listeners.get("close")?.(1000, Buffer.alloc(0));
        },
        terminate: () => {},
      } as unknown as WebSocket;

      const session = new DeepgramTtsSession(fakeWs);
      vi.advanceTimersByTime(19_999);
      expect(pingCalls).toBe(0);

      vi.advanceTimersByTime(1);
      expect(pingCalls).toBe(1);

      vi.advanceTimersByTime(20_000);
      expect(pingCalls).toBe(2);

      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs tts_turn_timing with socket open to first Speak and first Speak to first audio byte (N4)", async () => {
    const srv = await startMockTtsServer();
    servers.push(srv);

    const logs: Array<{ obj: Record<string, unknown>; msg: string }> = [];
    const adapter = new DeepgramTtsAdapter({
      apiKey: "dg-secret",
      baseUrl: srv.url,
      pingIntervalMs: 0,
      logger: {
        info: (obj, msg) => logs.push({ obj, msg }),
      },
    });

    const session = await adapter.open(DEFAULT_TTS_CFG);
    const serverWs = srv.sockets[0]!;

    // Simulate prewarm -> first Speak delay (~25 ms)
    await new Promise((r) => setTimeout(r, 25));

    const turn1 = session.startTurn(1, new AbortController().signal);
    const r1 = (async () => {
      for await (const c of turn1.audio) {
        void c;
      }
    })();
    turn1.push("Hello turn one.");
    turn1.end();

    // Simulate Speak -> first audio delay (~20 ms)
    await new Promise((r) => setTimeout(r, 20));
    serverWs.send(new Uint8Array(960), { binary: true });
    serverWs.send(JSON.stringify({ type: "Flushed", sequence_id: 1 }));
    await r1;

    await new Promise((r) => setTimeout(r, 20));
    const turn2 = session.startTurn(2, new AbortController().signal);
    const r2 = (async () => {
      for await (const c of turn2.audio) {
        void c;
      }
    })();
    turn2.push("Turn two.");
    turn2.end();

    await new Promise((r) => setTimeout(r, 15));
    serverWs.send(new Uint8Array(480), { binary: true });
    serverWs.send(JSON.stringify({ type: "Flushed", sequence_id: 2 }));
    await r2;
    await session.close();

    expect(logs).toHaveLength(2);
    expect(logs[0]!.msg).toBe("tts_turn_timing");
    expect(logs[0]!.obj).toMatchObject({
      event: "tts_turn_timing",
      turn_id: 1,
      socket_turn_index: 1,
      chars_pushed: 15,
      outcome: "ended",
      t_prev_turn_end_to_first_speak_ms: null,
    });
    expect(logs[0]!.obj.socket_open_ms as number).toBeGreaterThanOrEqual(0);
    expect(logs[0]!.obj.t_open_to_first_speak_ms as number).toBeGreaterThanOrEqual(15);
    expect(logs[0]!.obj.t_first_speak_to_first_audio_ms as number).toBeGreaterThanOrEqual(10);
    expect(logs[0]!.obj.t_first_flush_to_first_audio_ms as number).toBeGreaterThanOrEqual(10);

    expect(logs[1]!.obj).toMatchObject({
      event: "tts_turn_timing",
      turn_id: 2,
      socket_turn_index: 2,
      chars_pushed: 9,
      outcome: "ended",
    });
    expect(logs[1]!.obj.t_prev_turn_end_to_first_speak_ms as number).toBeGreaterThanOrEqual(10);
    expect(logs[1]!.obj.t_first_speak_to_first_audio_ms as number).toBeGreaterThanOrEqual(8);
  });

  it("reports usage.chars on each flushed chunk as the code points of all Speak text of the TtsTurn", async () => {
    const srv = await startMockTtsServer();
    servers.push(srv);

    const adapter = new DeepgramTtsAdapter({
      apiKey: "dg-secret",
      baseUrl: srv.url,
      pingIntervalMs: 0,
    });
    const session = await adapter.open(DEFAULT_TTS_CFG);
    const serverWs = srv.sockets[0]!;

    const receivedTexts: string[] = [];
    serverWs.on("message", (data, isBinary) => {
      if (!isBinary) {
        receivedTexts.push(rawToText(data));
      }
    });

    // TtsTurn 1: "Hi \u{1F600}" has 4 code points and a UTF-16 length of 5.
    const emojiText = "Hi \u{1F600}";
    expect(emojiText).toHaveLength(5);
    const turn1 = session.startTurn(1, new AbortController().signal);
    const chunks1: TtsAudioChunk[] = [];
    const reader1 = (async () => {
      for await (const c of turn1.audio) {
        chunks1.push(c);
      }
    })();

    turn1.push(emojiText);
    await vi.waitFor(() => expect(receivedTexts).toHaveLength(2), { timeout: 2000 });
    serverWs.send(new Uint8Array(960), { binary: true });
    serverWs.send(JSON.stringify({ type: "Flushed", sequence_id: 1 }));
    await vi.waitFor(() => expect(chunks1).toHaveLength(2), { timeout: 2000 });
    expect(chunks1[0]).toMatchObject({ type: "audio" });
    expect(chunks1[0]).not.toHaveProperty("usage");
    expect(chunks1[1]).toEqual({ type: "flushed", flushedChars: 5, usage: { chars: 4 } });

    turn1.push("Second sentence.");
    turn1.end();
    await vi.waitFor(() => expect(receivedTexts).toHaveLength(4), { timeout: 2000 });
    serverWs.send(new Uint8Array(480), { binary: true });
    serverWs.send(JSON.stringify({ type: "Flushed", sequence_id: 2 }));
    await reader1;

    expect(chunks1).toHaveLength(4);
    expect(chunks1[2]).not.toHaveProperty("usage");
    expect(chunks1[3]).toEqual({ type: "flushed", flushedChars: 21, usage: { chars: 20 } });

    // TtsTurn 2 starts at 0.
    const turn2 = session.startTurn(2, new AbortController().signal);
    const chunks2: TtsAudioChunk[] = [];
    const reader2 = (async () => {
      for await (const c of turn2.audio) {
        chunks2.push(c);
      }
    })();
    turn2.push("First sentence.");
    turn2.end();
    await vi.waitFor(() => expect(receivedTexts).toHaveLength(6), { timeout: 2000 });
    serverWs.send(new Uint8Array(480), { binary: true });
    serverWs.send(JSON.stringify({ type: "Flushed", sequence_id: 3 }));
    await reader2;
    await session.close();

    expect(chunks2).toHaveLength(2);
    expect(chunks2[1]).toEqual({ type: "flushed", flushedChars: 15, usage: { chars: 15 } });
    expect(receivedTexts.slice(0, 6)).toEqual([
      JSON.stringify({ type: "Speak", text: emojiText }),
      '{"type":"Flush"}',
      '{"type":"Speak","text":"Second sentence."}',
      '{"type":"Flush"}',
      '{"type":"Speak","text":"First sentence."}',
      '{"type":"Flush"}',
    ]);
  });
});
