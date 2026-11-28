import { Buffer } from "node:buffer";
import {
  AGENT_AUDIO_KIND,
  MIC_FRAME_BYTES,
  PROTOCOL_VERSION,
  ServerJsonEventSchema,
  decodeAgentAudioFrame,
  type ServerJsonEvent,
} from "@amadeus/protocol";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, type RawData } from "ws";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { rawDataToUint8Array, rawDataToUtf8 } from "./echo/raw-data.js";
import { OUTPUT_FRAME_BYTES } from "./echo/upsampler.js";

interface ReceivedWsState {
  readonly jsonEvents: ServerJsonEvent[];
  readonly binaryFrames: Uint8Array[];
  readonly closePromise: Promise<{ code: number; reason: string }>;
  waitForJsonCount(count: number): Promise<void>;
  waitForBinaryCount(count: number): Promise<void>;
}

function attachWsRecorder(ws: WebSocket): ReceivedWsState {
  const jsonEvents: ServerJsonEvent[] = [];
  const binaryFrames: Uint8Array[] = [];
  const jsonWaiters: Array<{ count: number; resolve: () => void }> = [];
  const binaryWaiters: Array<{ count: number; resolve: () => void }> = [];

  const notify = (
    waiters: Array<{ count: number; resolve: () => void }>,
    currentCount: number,
  ) => {
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (currentCount >= waiters[i]!.count) {
        waiters[i]!.resolve();
        waiters.splice(i, 1);
      }
    }
  };

  ws.on("message", (data: RawData, isBinary: boolean) => {
    if (isBinary) {
      binaryFrames.push(rawDataToUint8Array(data));
      notify(binaryWaiters, binaryFrames.length);
    } else {
      const parsed = ServerJsonEventSchema.parse(JSON.parse(rawDataToUtf8(data)));
      jsonEvents.push(parsed);
      notify(jsonWaiters, jsonEvents.length);
    }
  });

  const closePromise = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.once("close", (code, reasonBuf) => {
      resolve({ code, reason: reasonBuf.toString("utf8") });
    });
  });

  return {
    jsonEvents,
    binaryFrames,
    closePromise,
    waitForJsonCount(count: number): Promise<void> {
      if (jsonEvents.length >= count) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        jsonWaiters.push({ count, resolve });
      });
    },
    waitForBinaryCount(count: number): Promise<void> {
      if (binaryFrames.length >= count) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        binaryWaiters.push({ count, resolve });
      });
    },
  };
}

async function openWs(url: string): Promise<{ ws: WebSocket; rec: ReceivedWsState }> {
  const ws = new WebSocket(url);
  const rec = attachWsRecorder(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", (err) => reject(err));
  });
  return { ws, rec };
}

function makeMicFrame(seed: number): Uint8Array {
  const buf = new Uint8Array(MIC_FRAME_BYTES);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < MIC_FRAME_BYTES / 2; i += 1) {
    view.setInt16(i * 2, ((seed * 100 + i) % 10000) - 5000, true);
  }
  return buf;
}

describe("server config and /ws/voice echo integration", () => {
  const apps: FastifyInstance[] = [];
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const ws of sockets.splice(0)) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
      }
    }
    for (const app of apps.splice(0)) {
      await app.close();
    }
  });

  async function startTestApp(
    sessionConnectTtlMs?: number,
  ): Promise<{ baseUrl: string; wsUrl: string }> {
    const app = await buildApp({
      logger: false,
      ...(sessionConnectTtlMs !== undefined
        ? { config: { sessionConnectTtlMs } }
        : {}),
    });
    apps.push(app);
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    return {
      baseUrl: address,
      wsUrl: address.replace(/^http/i, "ws"),
    };
  }

  async function createSession(baseUrl: string): Promise<string> {
    const res = await fetch(`${baseUrl}/sessions`, { method: "POST" });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { session_id: string };
    expect(typeof body.session_id).toBe("string");
    expect(body.session_id.length).toBeGreaterThan(0);
    return body.session_id;
  }

  it("loads default config without requiring provider keys", () => {
    const cfg = loadConfig({});
    expect(cfg).toEqual({
      port: 8787,
      host: "127.0.0.1",
      logLevel: "info",
      sessionConnectTtlMs: 60_000,
    });
  });

  it("serves GET /healthz with { ok: true }", async () => {
    const { baseUrl } = await startTestApp();
    const res = await fetch(`${baseUrl}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("runs the full WS echo happy path with 50 frames and clean end_call", async () => {
    const { baseUrl, wsUrl } = await startTestApp();
    const sessionId = await createSession(baseUrl);

    const { ws, rec } = await openWs(
      `${wsUrl}/ws/voice?session_id=${encodeURIComponent(sessionId)}`,
    );
    sockets.push(ws);

    ws.send(
      JSON.stringify({
        type: "session_start",
        timezone: "Asia/Kolkata",
        protocol_version: 1,
      }),
    );

    await rec.waitForJsonCount(2);
    expect(rec.jsonEvents[0]).toEqual({
      type: "session_ready",
      session_id: sessionId,
      protocol_version: PROTOCOL_VERSION,
      timezone: "Asia/Kolkata",
    });
    expect(rec.jsonEvents[1]).toEqual({
      type: "state",
      state: "LISTENING",
    });

    // Duplicate session_start is ignored without error or extra session_ready.
    ws.send(
      JSON.stringify({
        type: "session_start",
        timezone: "UTC",
        protocol_version: 1,
      }),
    );

    for (let i = 0; i < 50; i += 1) {
      ws.send(makeMicFrame(i), { binary: true });
    }

    await rec.waitForJsonCount(3);
    await rec.waitForBinaryCount(50);

    expect(rec.jsonEvents).toHaveLength(3);
    expect(rec.jsonEvents[2]).toEqual({
      type: "audio_start",
      turn_id: 1,
      kind: "clip",
      seq: 0,
    });

    expect(rec.binaryFrames).toHaveLength(50);
    for (let seq = 0; seq < 50; seq += 1) {
      const decoded = decodeAgentAudioFrame(rec.binaryFrames[seq]!);
      expect(decoded.header).toEqual({
        kind: AGENT_AUDIO_KIND,
        version: PROTOCOL_VERSION,
        turn_id: 1,
        seq,
      });
      expect(decoded.pcm24k.byteLength).toBe(OUTPUT_FRAME_BYTES);
    }

    ws.send(JSON.stringify({ type: "end_call" }));
    await rec.waitForJsonCount(4);
    expect(rec.jsonEvents[3]).toEqual({
      type: "call_ended",
      reason: "user_end_call",
    });

    const closed = await rec.closePromise;
    expect(closed.code).toBe(1000);
  });

  it("rejects missing and unknown session_id with unknown_session and close 1008", async () => {
    const { wsUrl } = await startTestApp();

    for (const url of [
      `${wsUrl}/ws/voice`,
      `${wsUrl}/ws/voice?session_id=nonexistent-id`,
    ]) {
      const { ws, rec } = await openWs(url);
      sockets.push(ws);
      const closed = await rec.closePromise;
      expect(closed.code).toBe(1008);
      expect(rec.jsonEvents[0]).toMatchObject({
        type: "error",
        code: "unknown_session",
        recoverable: false,
      });
    }
  });

  it("expires unconnected sessions after SESSION_CONNECT_TTL_MS and returns unknown_session", async () => {
    const { baseUrl, wsUrl } = await startTestApp(40);
    const sessionId = await createSession(baseUrl);

    await new Promise((resolve) => setTimeout(resolve, 90));

    const { ws, rec } = await openWs(
      `${wsUrl}/ws/voice?session_id=${encodeURIComponent(sessionId)}`,
    );
    sockets.push(ws);
    const closed = await rec.closePromise;
    expect(closed.code).toBe(1008);
    expect(rec.jsonEvents[0]).toMatchObject({
      type: "error",
      code: "unknown_session",
      recoverable: false,
    });
  });

  it("rejects a second concurrent connection to the same session with session_in_use and close 1008", async () => {
    const { baseUrl, wsUrl } = await startTestApp();
    const sessionId = await createSession(baseUrl);
    const url = `${wsUrl}/ws/voice?session_id=${encodeURIComponent(sessionId)}`;

    const first = await openWs(url);
    sockets.push(first.ws);

    const second = await openWs(url);
    sockets.push(second.ws);

    const secondClosed = await second.rec.closePromise;
    expect(secondClosed.code).toBe(1008);
    expect(second.rec.jsonEvents[0]).toMatchObject({
      type: "error",
      code: "session_in_use",
      recoverable: false,
    });

    // First connection must remain intact and functional.
    first.ws.send(
      JSON.stringify({
        type: "session_start",
        timezone: "UTC",
        protocol_version: 1,
      }),
    );
    await first.rec.waitForJsonCount(2);
    expect(first.rec.jsonEvents[0]).toMatchObject({ type: "session_ready" });

    first.ws.send(JSON.stringify({ type: "end_call" }));
    const firstClosed = await first.rec.closePromise;
    expect(firstClosed.code).toBe(1000);

    // Session is cleaned up on close, so subsequent connect gets unknown_session.
    const third = await openWs(url);
    sockets.push(third.ws);
    const thirdClosed = await third.rec.closePromise;
    expect(thirdClosed.code).toBe(1008);
    expect(third.rec.jsonEvents[0]).toMatchObject({
      type: "error",
      code: "unknown_session",
    });
  });

  it("rejects malformed JSON and schema-invalid messages with bad_message and close 1002", async () => {
    const { baseUrl, wsUrl } = await startTestApp();

    for (const payload of [
      "{not-valid-json",
      JSON.stringify({
        type: "session_start",
        timezone: "Mars/Olympus",
        protocol_version: 1,
      }),
    ]) {
      const sessionId = await createSession(baseUrl);
      const { ws, rec } = await openWs(
        `${wsUrl}/ws/voice?session_id=${encodeURIComponent(sessionId)}`,
      );
      sockets.push(ws);
      ws.send(payload);
      const closed = await rec.closePromise;
      expect(closed.code).toBe(1002);
      expect(rec.jsonEvents[0]).toMatchObject({
        type: "error",
        code: "bad_message",
        recoverable: false,
      });
    }
  });

  it("rejects session_start with protocol_version !== 1 with protocol_mismatch and close 1002", async () => {
    const { baseUrl, wsUrl } = await startTestApp();
    const sessionId = await createSession(baseUrl);
    const { ws, rec } = await openWs(
      `${wsUrl}/ws/voice?session_id=${encodeURIComponent(sessionId)}`,
    );
    sockets.push(ws);

    ws.send(
      JSON.stringify({
        type: "session_start",
        timezone: "UTC",
        protocol_version: 2,
      }),
    );

    const closed = await rec.closePromise;
    expect(closed.code).toBe(1002);
    expect(rec.jsonEvents[0]).toMatchObject({
      type: "error",
      code: "protocol_mismatch",
      recoverable: false,
    });
  });

  it("rejects binary audio before session_ready with bad_sequence and close 1002", async () => {
    const { baseUrl, wsUrl } = await startTestApp();
    const sessionId = await createSession(baseUrl);
    const { ws, rec } = await openWs(
      `${wsUrl}/ws/voice?session_id=${encodeURIComponent(sessionId)}`,
    );
    sockets.push(ws);

    ws.send(makeMicFrame(0), { binary: true });

    const closed = await rec.closePromise;
    expect(closed.code).toBe(1002);
    expect(rec.jsonEvents[0]).toMatchObject({
      type: "error",
      code: "bad_sequence",
      recoverable: false,
    });
  });

  it("rejects valid session_start JSON sent as a BINARY frame before session_ready with bad_sequence and close 1002", async () => {
    const { baseUrl, wsUrl } = await startTestApp();
    const sessionId = await createSession(baseUrl);
    const { ws, rec } = await openWs(
      `${wsUrl}/ws/voice?session_id=${encodeURIComponent(sessionId)}`,
    );
    sockets.push(ws);

    const validSessionStartBytes = Buffer.from(
      JSON.stringify({
        type: "session_start",
        timezone: "UTC",
        protocol_version: 1,
      }),
      "utf8",
    );
    ws.send(validSessionStartBytes, { binary: true });

    const closed = await rec.closePromise;
    expect(closed.code).toBe(1002);
    expect(rec.jsonEvents[0]).toMatchObject({
      type: "error",
      code: "bad_sequence",
      recoverable: false,
    });
  });

  it("rejects binary frames whose size is not 640 B with bad_frame_size and close 1002", async () => {
    const { baseUrl, wsUrl } = await startTestApp();
    const sessionId = await createSession(baseUrl);
    const { ws, rec } = await openWs(
      `${wsUrl}/ws/voice?session_id=${encodeURIComponent(sessionId)}`,
    );
    sockets.push(ws);

    ws.send(
      JSON.stringify({
        type: "session_start",
        timezone: "UTC",
        protocol_version: 1,
      }),
    );
    await rec.waitForJsonCount(2);

    ws.send(new Uint8Array(639), { binary: true });

    const closed = await rec.closePromise;
    expect(closed.code).toBe(1002);
    expect(rec.jsonEvents[2]).toMatchObject({
      type: "error",
      code: "bad_frame_size",
      recoverable: false,
    });
  });
});
