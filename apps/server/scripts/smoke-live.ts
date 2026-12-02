import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseWav } from "@amadeus/audio";
import {
  MIC_FRAME_BYTES,
  ServerJsonEventSchema,
  type ServerJsonEvent,
  type TurnMetricsEvent,
} from "@amadeus/protocol";
import WebSocket, { type RawData } from "ws";
import { buildApp } from "../src/app.js";
import { rawDataToUtf8 } from "../src/ws/raw-data.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const FIXTURE_WAV = path.join(REPO_ROOT, "fixtures/audio/speech-normal.wav");

const FRAME_INTERVAL_MS = 20;
const ESTIMATED_TURNS = 4;
const HISTORY_TOKEN_CAP = 1500;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  const wavBytes = new Uint8Array(await readFile(FIXTURE_WAV));
  const parsed = parseWav(wavBytes);
  const pcm16 = new Uint8Array(parsed.samples.byteLength);
  const view = new DataView(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
  for (let i = 0; i < parsed.samples.length; i += 1) {
    view.setInt16(i * 2, parsed.samples[i] ?? 0, true);
  }
  const totalFrames = Math.floor(pcm16.byteLength / MIC_FRAME_BYTES);
  const durationSec = (totalFrames * FRAME_INTERVAL_MS) / 1000;

  console.log("=== Live Smoke Budget (pre-request) ===");
  console.log(
    JSON.stringify({
      fixture: "fixtures/audio/speech-normal.wav",
      sampleRate: parsed.sampleRate,
      frames640B: totalFrames,
      sttAudioSec: Number(durationSec.toFixed(2)),
      estimatedTurns: ESTIMATED_TURNS,
      maxPlannedLlmRequests: ESTIMATED_TURNS * 2,
      historyTokenBudgetPerRequest: HISTORY_TOKEN_CAP,
      estimatedMaxPromptTokens: ESTIMATED_TURNS * HISTORY_TOKEN_CAP,
    }),
  );

  const app = await buildApp({ voiceMode: "agent", logger: { level: "warn" } });
  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  const wsUrl = baseUrl.replace(/^http/i, "ws");

  try {
    const createRes = await fetch(`${baseUrl}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "agent" }),
    });
    if (!createRes.ok) {
      throw new Error(`POST /sessions failed: ${createRes.status}`);
    }
    const { session_id } = (await createRes.json()) as { session_id: string };

    const ws = new WebSocket(
      `${wsUrl}/ws/voice?session_id=${encodeURIComponent(session_id)}`,
    );
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    const metrics: TurnMetricsEvent[] = [];
    const errors: ServerJsonEvent[] = [];
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => {
      readyResolve = r;
    });
    let closeResolve!: () => void;
    const closePromise = new Promise<void>((r) => {
      closeResolve = r;
    });

    const rxBytesByTurn = new Map<number, number>();
    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(data)
          ? data
          : Buffer.from(data as ArrayBuffer);
        if (buf.byteLength >= 10) {
          const turnId = buf.readUInt32LE(2);
          rxBytesByTurn.set(
            turnId,
            (rxBytesByTurn.get(turnId) ?? 0) + (buf.byteLength - 10),
          );
        }
        return;
      }
      const ev = ServerJsonEventSchema.parse(JSON.parse(rawDataToUtf8(data)));
      if (ev.type === "session_ready") {
        readyResolve();
      } else if (ev.type === "turn_metrics") {
        metrics.push(ev);
      } else if (ev.type === "error") {
        errors.push(ev);
      } else if (ev.type === "agent_audio_end") {
        const playedMs = (rxBytesByTurn.get(ev.turn_id) ?? ev.total_bytes) / 48;
        ws.send(
          JSON.stringify({
            type: "playback_done",
            turn_id: ev.turn_id,
            played_ms: playedMs,
          }),
        );
      }
    });
    ws.once("close", () => closeResolve());

    ws.send(
      JSON.stringify({
        type: "session_start",
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
        protocol_version: 1,
      }),
    );
    await readyPromise;

    const tStart = performance.now();
    for (let seq = 0; seq < totalFrames; seq += 1) {
      const targetAt = tStart + (seq + 1) * FRAME_INTERVAL_MS;
      const waitMs = targetAt - performance.now();
      if (waitMs > 1) {
        await sleep(waitMs);
      }
      const slice = pcm16.subarray(
        seq * MIC_FRAME_BYTES,
        (seq + 1) * MIC_FRAME_BYTES,
      );
      ws.send(slice, { binary: true });
    }

    await sleep(3000);
    ws.send(JSON.stringify({ type: "end_call" }));
    await Promise.race([closePromise, sleep(2000)]);
    if (ws.readyState === WebSocket.OPEN) {
      ws.close();
    }

    console.log("=== Per-Turn Stage Timings (DESIGN §5.2 / §6.2) ===");
    console.table(
      metrics.map((m) => ({
        turn_id: m.turn_id,
        vad_end_ms: m.vad_end_ms,
        stt_final_ms: m.stt_final_ms,
        llm_first_token_ms: m.llm_first_token_ms,
        first_sentence_ms: m.first_sentence_ms,
        tool_ms: m.tool_ms,
        ack_audio_ms: m.ack_audio_ms,
        tts_first_audio_ms: m.tts_first_audio_ms,
        total_ms: m.total_ms,
        llm_provider: m.llm_provider,
        outcome: m.outcome,
      })),
    );
    if (errors.length > 0) {
      console.log("Errors:", JSON.stringify(errors));
    }
  } finally {
    await app.close();
  }
}

main().catch((err: unknown) => {
  console.error("Live smoke failed:", err);
  process.exit(1);
});
