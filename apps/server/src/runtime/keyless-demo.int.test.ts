// Locked test of run 20261226-0636-keyless, subtask S4: the proof test of the keyless demo.
// It streams fixtures/audio/speech-normal.wav through the real Silero VAD, the real runtime, the real tool
// executor and the demo STT, LLM and TTS adapters (VOICE_ADAPTERS=demo). It needs no API key and no network.
// HTTP requests use app.inject (lesson L-9). app.listen is only for the WebSocket.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseWav } from "@amadeus/audio";
import {
  GetSessionResponseSchema,
  MIC_FRAME_BYTES,
  ServerJsonEventSchema,
  decodeAgentAudioFrame,
  type GetSessionResponse,
  type ServerJsonEvent,
} from "@amadeus/protocol";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, type RawData } from "ws";
import { loadDemoScript } from "../adapters/fakes/demo-script.js";
import { demoTtsAudioBytes } from "../adapters/fakes/demo-tts.js";
import type { AgentSessionHandle } from "../agent/handler.js";
import { buildApp } from "../app.js";
import { SEEDED_ORDERS } from "../tools/order-status.js";
import { rawDataToUint8Array, rawDataToUtf8 } from "../ws/raw-data.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../../..");
const SPEECH_NORMAL_WAV = path.join(REPO_ROOT, "fixtures/audio/speech-normal.wav");

const FRAME_MS = 20;
const PCM_24K_BYTES_PER_MS = 48;
/** The file positions (5.20 s, 7.60 s, 10.10 s) where the stream holds until the turn before is complete. */
const HOLD_FRAMES = [260, 380, 505] as const;
const DEADLINE_MS = 45_000;

const R1 = "Hello. I can check the status of an order. Please tell me the order number.";
const R2 =
  "Order 1042 is in transit with BlueDart. Your Wireless Headphones should arrive tomorrow by 6 PM.";
const R3 = "Order 1042 should arrive tomorrow by 6 PM.";
const R4 = "The carrier of order 1042 is BlueDart.";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

describe("keyless demo: VOICE_ADAPTERS=demo with speech-normal.wav", () => {
  const apps: FastifyInstance[] = [];
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const ws of sockets.splice(0)) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
      }
    }
    for (const app of apps.splice(0)) {
      await app.close();
    }
  });

  it(
    "gives 4 demo turns with the script lines, one get_order_status call and the stored session rows",
    async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const script = loadDemoScript();

      const wav = parseWav(new Uint8Array(await readFile(SPEECH_NORMAL_WAV)));
      expect(wav.sampleRate).toBe(16_000);
      expect(wav.channels).toBe(1);
      const pcm = new Uint8Array(wav.samples.length * 2);
      const pcmView = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
      for (let i = 0; i < wav.samples.length; i += 1) {
        pcmView.setInt16(i * 2, wav.samples[i] ?? 0, true);
      }
      const totalFrames = Math.floor(pcm.byteLength / MIC_FRAME_BYTES);
      expect(totalFrames).toBeGreaterThan(HOLD_FRAMES[2]);

      let handle: AgentSessionHandle | null = null;
      const app = await buildApp({
        logger: false,
        databasePath: ":memory:",
        voiceMode: "agent",
        agentOptions: {
          env: { VOICE_ADAPTERS: "demo" },
          sessionConfig: { msPerChar: 10 },
          onSessionCreated: (h) => {
            handle = h;
          },
        },
      });
      apps.push(app);
      const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
      const wsUrl = baseUrl.replace(/^http/i, "ws");

      const created = await app.inject({ method: "POST", url: "/sessions", payload: { mode: "agent" } });
      expect(created.statusCode).toBe(201);
      const sessionId = (created.json() as { session_id: string }).session_id;

      const ws = new WebSocket(`${wsUrl}/ws/voice?session_id=${encodeURIComponent(sessionId)}`);
      sockets.push(ws);

      const events: ServerJsonEvent[] = [];
      const binaryBytesByTurn = new Map<number, number>();
      ws.on("message", (data: RawData, isBinary: boolean) => {
        if (isBinary) {
          const { header, pcm24k } = decodeAgentAudioFrame(rawDataToUint8Array(data));
          binaryBytesByTurn.set(header.turn_id, (binaryBytesByTurn.get(header.turn_id) ?? 0) + pcm24k.byteLength);
          return;
        }
        const event = ServerJsonEventSchema.parse(JSON.parse(rawDataToUtf8(data)));
        events.push(event);
        if (event.type === "agent_audio_end" && ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: "playback_done",
              turn_id: event.turn_id,
              played_ms: event.total_bytes / PCM_24K_BYTES_PER_MS,
            }),
          );
        }
      });
      const closed = new Promise<{ code: number }>((resolve) => {
        ws.once("close", (code) => resolve({ code }));
      });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });

      const startedAt = Date.now();
      const waitFor = async (condition: () => boolean, what: string): Promise<void> => {
        while (!condition()) {
          if (Date.now() - startedAt > DEADLINE_MS) {
            throw new Error(`Timed out: ${what}`);
          }
          await sleep(10);
        }
      };

      /** true when turn n (from 1) has its turn_metrics event and a later LISTENING state event. */
      const turnComplete = (n: number): boolean => {
        let metricsSeen = 0;
        let metricsIndex = -1;
        events.forEach((e, index) => {
          if (e.type === "turn_metrics") {
            metricsSeen += 1;
            if (metricsSeen === n) metricsIndex = index;
          }
        });
        if (metricsIndex < 0) return false;
        return events.some((e, index) => index > metricsIndex && e.type === "state" && e.state === "LISTENING");
      };

      ws.send(JSON.stringify({ type: "session_start", timezone: "UTC", protocol_version: 1 }));
      await waitFor(
        () =>
          events.some((e) => e.type === "session_ready") &&
          events.some((e) => e.type === "state" && e.state === "LISTENING"),
        "session_ready and LISTENING",
      );

      // Paced send: one 640 B frame each 20 ms.
      const silence = new Uint8Array(MIC_FRAME_BYTES);
      const streamStart = performance.now();
      let sent = 0;
      const sendFrame = async (frame: Uint8Array): Promise<void> => {
        const target = streamStart + sent * FRAME_MS;
        while (true) {
          const remaining = target - performance.now();
          if (remaining <= 1) break;
          await sleep(remaining >= 16 ? remaining - 12 : 1);
        }
        if (Date.now() - startedAt > DEADLINE_MS) {
          throw new Error("Timed out while the audio was sent");
        }
        ws.send(frame, { binary: true });
        sent += 1;
      };
      const holdUntil = async (n: number): Promise<void> => {
        while (!turnComplete(n)) {
          await sendFrame(silence);
        }
      };

      for (let frameIndex = 0; frameIndex < totalFrames; frameIndex += 1) {
        const hold = HOLD_FRAMES.indexOf(frameIndex as (typeof HOLD_FRAMES)[number]);
        if (hold >= 0) {
          await holdUntil(hold + 1);
        }
        await sendFrame(pcm.subarray(frameIndex * MIC_FRAME_BYTES, (frameIndex + 1) * MIC_FRAME_BYTES));
      }
      await holdUntil(4);

      ws.send(JSON.stringify({ type: "end_call" }));
      await waitFor(() => events.some((e) => e.type === "call_ended"), "call_ended");
      expect((await closed).code).toBe(1000);
      expect(handle).not.toBeNull();

      // ---- the events of the client ----------------------------------------------------------------------
      expect(events.filter((e) => e.type === "error")).toEqual([]);
      const callEnded = events.find((e) => e.type === "call_ended");
      expect(callEnded).toMatchObject({ type: "call_ended", reason: "user_end_call" });

      const finals = events.flatMap((e) => (e.type === "transcript_final" ? [e] : []));
      expect(finals.map((e) => e.text)).toEqual(script.lines.slice(0, 4));
      const turnIds = finals.map((e) => e.turn_id);
      expect(new Set(turnIds).size).toBe(4);

      const metrics = events.flatMap((e) => (e.type === "turn_metrics" ? [e] : []));
      expect(metrics).toHaveLength(4);
      expect(metrics.map((m) => m.turn_id)).toEqual(turnIds);
      for (const m of metrics) {
        expect(m.outcome).toBe("ok");
        expect(m.interrupted).toBe(false);
        expect(m.llm_provider).toBe("demo-llm:demo-rule-v1");
        expect(m.total_ms).not.toBeNull();
      }

      const agentTextOf = (turnId: number): string =>
        events
          .flatMap((e) => (e.type === "agent_text" && e.turn_id === turnId ? [e.text] : []))
          .join(" ");
      expect(turnIds.map((id) => agentTextOf(id))).toEqual([R1, R2, R3, R4]);
      expect(R2).toContain("in transit");

      const toolStatus = events.flatMap((e) =>
        e.type === "tool_status" ? [`${e.turn_id}:${e.name}:${e.phase}`] : [],
      );
      expect(toolStatus).toEqual([
        `${turnIds[1]}:get_order_status:started`,
        `${turnIds[1]}:get_order_status:succeeded`,
      ]);

      const audioEnds = events.flatMap((e) => (e.type === "agent_audio_end" ? [e] : []));
      expect(audioEnds.map((e) => e.turn_id)).toEqual(turnIds);
      for (const end of audioEnds) {
        expect(end.total_bytes).toBe(binaryBytesByTurn.get(end.turn_id));
      }
      const totalBytesOf = (turnId: number): number => audioEnds.find((e) => e.turn_id === turnId)!.total_bytes;
      expect(demoTtsAudioBytes(73, 10)).toBe(35040);
      expect(totalBytesOf(turnIds[0]!)).toBe(35040);
      expect(totalBytesOf(turnIds[0]!)).toBeGreaterThan(totalBytesOf(turnIds[3]!));

      const replyStarts = events.flatMap((e) => (e.type === "audio_start" && e.kind === "reply" ? [e.turn_id] : []));
      expect(replyStarts).toEqual(turnIds);

      // ---- the 2 start offsets of turn_metrics (wfall-4) -------------------------------------------------------
      const EPS = 0.001;
      // A1: the first-sentence bar ends where the TTS first-audio bar starts.
      for (const m of metrics) {
        if (
          m.first_sentence_start_ms !== null &&
          m.first_sentence_ms !== null &&
          m.total_ms !== null &&
          m.tts_first_audio_ms !== null
        ) {
          expect(
            Math.abs(m.first_sentence_start_ms + m.first_sentence_ms - (m.total_ms - m.tts_first_audio_ms)),
          ).toBeLessThanOrEqual(EPS);
        }
      }
      const llmFirstTokenEndOf = (m: (typeof metrics)[number]): number =>
        (m.vad_end_ms ?? Number.NaN) + (m.stt_final_ms ?? Number.NaN) + (m.llm_first_token_ms ?? Number.NaN);
      // A2: each plain turn has no tool start, and its first sentence starts at the first LLM token.
      for (const index of [0, 2, 3]) {
        const m = metrics[index]!;
        expect(m.tool_start_ms).toBeNull();
        expect(m.first_sentence_start_ms).not.toBeNull();
        expect(Math.abs((m.first_sentence_start_ms ?? Number.NaN) - llmFirstTokenEndOf(m))).toBeLessThanOrEqual(EPS);
      }
      // A3: the tool turn starts its tool bar after the first LLM token and its first sentence after the tool bar.
      const toolTurn = metrics[1]!;
      expect(toolTurn.tool_start_ms).not.toBeNull();
      expect(toolTurn.tool_ms).not.toBeNull();
      expect(toolTurn.first_sentence_start_ms).not.toBeNull();
      expect(toolTurn.tool_start_ms!).toBeGreaterThanOrEqual(llmFirstTokenEndOf(toolTurn) - EPS);
      expect(toolTurn.first_sentence_start_ms!).toBeGreaterThanOrEqual(
        toolTurn.tool_start_ms! + toolTurn.tool_ms! - EPS,
      );

      // ---- the stored rows of GET /sessions/:id --------------------------------------------------------------
      // The database rows are written off the hot path: read again until the session has ended (10 s or less).
      const readUntil = Date.now() + 10_000;
      let stored: GetSessionResponse;
      while (true) {
        const res = await app.inject({ method: "GET", url: `/sessions/${sessionId}` });
        expect(res.statusCode).toBe(200);
        stored = GetSessionResponseSchema.parse(res.json());
        if ((stored.session.ended_at !== null && stored.metrics.length >= 4) || Date.now() > readUntil) {
          break;
        }
        await sleep(20);
      }
      expect(stored.session.ended_at).not.toBeNull();
      expect(stored.session.end_reason).toBe("user_end_call");
      const userItems = stored.transcript.filter((t) => t.role === "user");
      const agentItems = stored.transcript.filter((t) => t.role === "agent");
      expect(userItems.map((t) => t.text)).toEqual(script.lines.slice(0, 4));
      expect(agentItems.map((t) => t.text)).toEqual([R1, R2, R3, R4]);
      for (const item of agentItems) {
        expect(item.kind).toBe("reply");
        expect(item.interrupted).toBe(false);
      }
      const storedToolCalls = stored.transcript.flatMap((t) => t.tool_calls);
      expect(storedToolCalls).toHaveLength(1);
      expect(storedToolCalls[0]).toMatchObject({
        name: "get_order_status",
        args: { order_id: "1042" },
        ok: true,
      });
      expect(storedToolCalls[0]!.result).toEqual(SEEDED_ORDERS["1042"]);
      expect(stored.metrics).toHaveLength(4);
      for (const m of stored.metrics) {
        expect(m.llm_provider).toBe("demo-llm:demo-rule-v1");
        expect(m.total_ms).not.toBeNull();
        expect(m.outcome).toBe("ok");
      }
      // A4: the stored rows give the same 2 start offsets as the WebSocket events.
      expect(stored.metrics.map((m) => [m.turn_id, m.first_sentence_start_ms, m.tool_start_ms])).toEqual(
        metrics.map((m) => [m.turn_id, m.first_sentence_start_ms, m.tool_start_ms]),
      );
      expect(stored.errors).toEqual([]);
      expect(stored.session.config).toMatchObject({
        providers: {
          vad: "silero",
          stt: "demo",
          llm: { provider: "demo" },
          tts: { provider: "demo" },
        },
      });

      expect(fetchSpy).not.toHaveBeenCalled();
    },
    60_000,
  );
});
