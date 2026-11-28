import {
  MIC_FRAME_BYTES,
  PROTOCOL_VERSION,
  ServerJsonEventSchema,
  decodeAgentAudioFrame,
} from "@amadeus/protocol";
import { WebSocket } from "ws";
import { loadConfig } from "../config.js";
import { rawDataToUint8Array, rawDataToUtf8 } from "./raw-data.js";
import { OUTPUT_FRAME_BYTES } from "./upsampler.js";

const TOTAL_FRAMES = 250;
const FRAME_INTERVAL_MS = 20;
const HEALTHZ_TIMEOUT_MS = 5_000;
const HEALTHZ_POLL_MS = 100;
const DRAIN_TIMEOUT_MS = 3_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) {
    throw new Error("Cannot compute quantile of empty array");
  }
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(q * sorted.length) - 1),
  );
  return sorted[idx]!;
}

async function waitForHealthz(baseUrl: string, timeoutMs: number): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  let lastErr: unknown;

  while (performance.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/healthz`);
      if (res.ok) {
        const body = (await res.json()) as { ok?: unknown };
        if (body.ok === true) {
          return;
        }
      }
      lastErr = new Error(`Unexpected /healthz status ${res.status}`);
    } catch (error) {
      lastErr = error;
    }
    await sleep(HEALTHZ_POLL_MS);
  }

  throw new Error(
    `Server not ready at ${baseUrl}/healthz within ${timeoutMs} ms: ${String(lastErr)}`,
  );
}

function makeTestFrame(frameIdx: number): Uint8Array {
  const buf = new Uint8Array(MIC_FRAME_BYTES);
  const view = new DataView(buf.buffer);
  const samplesPerFrame = MIC_FRAME_BYTES / 2;
  const freqHz = 1000;
  const sampleRate = 16_000;
  for (let i = 0; i < samplesPerFrame; i += 1) {
    const n = frameIdx * samplesPerFrame + i;
    const val = Math.round(
      8000 * Math.sin((2 * Math.PI * freqHz * n) / sampleRate),
    );
    view.setInt16(i * 2, val, true);
  }
  return buf;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const baseUrl =
    process.env.SERVER_URL ?? `http://${config.host}:${config.port}`;
  const wsUrl = baseUrl.replace(/^http/i, "ws");

  await waitForHealthz(baseUrl, HEALTHZ_TIMEOUT_MS);

  const sessionRes = await fetch(`${baseUrl}/sessions`, { method: "POST" });
  if (sessionRes.status !== 201) {
    throw new Error(`POST /sessions failed with status ${sessionRes.status}`);
  }
  const { session_id: sessionId } = (await sessionRes.json()) as {
    session_id: string;
  };

  const ws = new WebSocket(
    `${wsUrl}/ws/voice?session_id=${encodeURIComponent(sessionId)}`,
  );

  const sentAtMs = new Map<number, number>();
  const latenciesMs: number[] = [];
  let sawReady = false;
  let sawListening = false;
  let sawAudioStart = false;
  let sawCallEnded = false;

  let resolveReady!: () => void;
  const readyPromise = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });

  let resolveAllReceived!: () => void;
  const allReceivedPromise = new Promise<void>((resolve) => {
    resolveAllReceived = resolve;
  });

  let resolveClosed!: (code: number) => void;
  const closedPromise = new Promise<number>((resolve) => {
    resolveClosed = resolve;
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", (err) => reject(err));
  });

  ws.on("close", (code) => {
    resolveClosed(code);
  });

  ws.on("message", (data, isBinary) => {
    if (!isBinary) {
      const parsed = ServerJsonEventSchema.parse(JSON.parse(rawDataToUtf8(data)));
      if (parsed.type === "error") {
        throw new Error(`Server error event: ${parsed.code} - ${parsed.message}`);
      }
      if (parsed.type === "session_ready") {
        sawReady = true;
      } else if (parsed.type === "state" && parsed.state === "LISTENING") {
        sawListening = true;
      } else if (parsed.type === "audio_start") {
        if (parsed.turn_id !== 1 || parsed.kind !== "clip" || parsed.seq !== 0) {
          throw new Error(`Unexpected audio_start: ${JSON.stringify(parsed)}`);
        }
        sawAudioStart = true;
      } else if (parsed.type === "call_ended") {
        sawCallEnded = true;
      }
      if (sawReady && sawListening) {
        resolveReady();
      }
      return;
    }

    const bytes = rawDataToUint8Array(data);

    const decoded = decodeAgentAudioFrame(bytes);
    if (
      decoded.header.turn_id !== 1 ||
      decoded.pcm24k.byteLength !== OUTPUT_FRAME_BYTES
    ) {
      throw new Error(
        `Unexpected agent_audio frame: turn_id=${decoded.header.turn_id} bytes=${decoded.pcm24k.byteLength}`,
      );
    }

    const t0 = sentAtMs.get(decoded.header.seq);
    if (t0 === undefined) {
      throw new Error(`Received unknown/duplicate seq ${decoded.header.seq}`);
    }
    sentAtMs.delete(decoded.header.seq);
    latenciesMs.push(performance.now() - t0);

    if (latenciesMs.length === TOTAL_FRAMES) {
      resolveAllReceived();
    }
  });

  ws.send(
    JSON.stringify({
      type: "session_start",
      timezone: "UTC",
      protocol_version: PROTOCOL_VERSION,
    }),
  );
  await readyPromise;

  const startMs = performance.now();
  for (let seq = 0; seq < TOTAL_FRAMES; seq += 1) {
    const targetMs = startMs + seq * FRAME_INTERVAL_MS;
    const waitMs = targetMs - performance.now();
    if (waitMs > 1) {
      await sleep(waitMs);
    }
    const frame = makeTestFrame(seq);
    sentAtMs.set(seq, performance.now());
    ws.send(frame, { binary: true });
  }

  await Promise.race([
    allReceivedPromise,
    sleep(DRAIN_TIMEOUT_MS),
  ]);

  ws.send(JSON.stringify({ type: "end_call" }));
  const closeCode = await Promise.race([
    closedPromise,
    sleep(DRAIN_TIMEOUT_MS).then(() => -1),
  ]);

  const sent = TOTAL_FRAMES;
  const received = latenciesMs.length;
  const lost = sent - received;
  const sorted = [...latenciesMs].sort((a, b) => a - b);

  if (sorted.length === 0) {
    throw new Error("No echoed frames received");
  }

  const median = quantile(sorted, 0.5);
  const p90 = quantile(sorted, 0.9);
  const max = sorted[sorted.length - 1]!;

  console.log(
    `smoke:echo frames sent=${sent} received=${received} lost=${lost} audio_start=${String(sawAudioStart)} call_ended=${String(sawCallEnded)} close_code=${closeCode}`,
  );
  console.log(
    `smoke:echo latency_ms (n=${received}): median=${median.toFixed(2)} p90=${p90.toFixed(2)} max=${max.toFixed(2)}`,
  );

  if (lost !== 0) {
    process.exitCode = 1;
  }
  if (!sawAudioStart || !sawCallEnded || closeCode !== 1000) {
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error("smoke:echo failed:", error);
  process.exit(1);
});
