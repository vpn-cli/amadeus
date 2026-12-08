import { createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encodePcm16Wav, parseWav } from "@amadeus/audio";
import {
  MIC_FRAME_BYTES,
  ServerJsonEventSchema,
  decodeAgentAudioFrame,
  type ServerJsonEvent,
  type TurnMetricsEvent,
} from "@amadeus/protocol";
import WebSocket, { type RawData } from "ws";
import { resolveAdapterSelection } from "../src/adapters/factory.js";
import { parseAudacityLabels } from "../src/adapters/fakes/fake-vad.js";
import type { AgentSessionHandle } from "../src/agent/handler.js";
import { buildApp } from "../src/app.js";
import { rawDataToUint8Array, rawDataToUtf8 } from "../src/ws/raw-data.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const FIXTURE_WAV = path.join(REPO_ROOT, "fixtures/audio/speech-normal.wav");
const FIXTURE_LABELS = path.join(
  REPO_ROOT,
  "fixtures/audio/speech-normal.labels.txt",
);
const OUT_DIR = path.join(REPO_ROOT, "handoff/out");

const FRAME_INTERVAL_MS = 20;
const SAMPLES_PER_FRAME = 320;
const SAMPLE_RATE_16K = 16_000;
const SAMPLE_RATE_24K = 24_000;
const PCM_24K_BYTES_PER_MS = 48;
const UTTERANCE_PRE_PAD_MS = 100;
const UTTERANCE_POST_PAD_MS = 100;
const POST_PLAYBACK_SILENCE_MS = 1_000;
const TURN_TIMEOUT_MS = 15_000;
const HISTORY_TOKEN_CAP = 1_500;
const ZERO_FRAME_640B = new Uint8Array(MIC_FRAME_BYTES);

interface CliOptions {
  readonly fixtureTiming: boolean;
  readonly stepOverride: number | null;
}

interface UtteranceSlice {
  readonly index: number;
  readonly labelText: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly pcm16Frames: readonly Uint8Array[];
}

interface RecordedRuntimeLog {
  readonly time?: number;
  readonly level?: number;
  readonly msg?: string;
  readonly event?: unknown;
  readonly effect?: unknown;
  readonly turnId?: number;
  readonly [key: string]: unknown;
}

interface TurnReportRow {
  readonly turn: number;
  readonly turn_id: number | null;
  readonly user_text: string;
  readonly agent_text: string;
  readonly tool_calls: ReadonlyArray<{
    readonly name: string;
    readonly args: unknown;
    readonly ok: boolean;
  }>;
  readonly ack_source: "clip" | "model" | null;
  readonly outcome: string;
  readonly vad_end_ms: number | null;
  readonly stt_final_ms: number | null;
  readonly llm_first_token_ms: number | null;
  readonly first_sentence_ms: number | null;
  readonly tool_ms: number | null;
  readonly ack_audio_ms: number | null;
  readonly tts_first_audio_ms: number | null;
  readonly total_ms: number | null;
  readonly llm_provider: string | null;
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  let fixtureTiming = false;
  let stepOverride: number | null = null;
  for (const arg of argv) {
    if (arg === "--fixture-timing") {
      fixtureTiming = true;
    } else if (arg.startsWith("--step=")) {
      const parsed = Number(arg.slice("--step=".length));
      if (Number.isInteger(parsed) && parsed >= 0) {
        stepOverride = parsed;
      }
    }
  }
  return { fixtureTiming, stepOverride };
}

export function inferStageMixStep(
  env: Record<string, string | undefined> = process.env,
): number {
  const sel = resolveAdapterSelection(env);
  if (
    sel.vad === "silero" &&
    sel.stt === "fake" &&
    sel.llm === "fake" &&
    sel.tts === "fake"
  ) {
    return 1;
  }
  if (
    sel.vad === "silero" &&
    sel.stt === "deepgram" &&
    sel.llm === "fake" &&
    sel.tts === "fake"
  ) {
    return 2;
  }
  if (
    sel.vad === "silero" &&
    sel.stt === "deepgram" &&
    sel.llm === "groq" &&
    sel.tts === "fake"
  ) {
    return 3;
  }
  if (
    sel.vad === "silero" &&
    sel.stt === "deepgram" &&
    sel.llm === "groq" &&
    sel.tts === "deepgram"
  ) {
    return 4;
  }
  if (
    sel.vad === "silero" &&
    sel.stt === "groq-whisper" &&
    sel.llm === "groq" &&
    sel.tts === "deepgram"
  ) {
    return 5;
  }
  return 0;
}

/**
 * Paces outbound frames against an absolute wall clock (`start + k * intervalMs`),
 * sending all frames that are due on each wakeup tick to avoid timer drift.
 */
export class AbsoluteFramePacer {
  readonly #intervalMs: number;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  #startMs: number | null = null;
  #sentCount = 0;

  constructor(
    options: {
      readonly intervalMs?: number;
      readonly now?: () => number;
      readonly sleep?: (ms: number) => Promise<void>;
    } = {},
  ) {
    this.#intervalMs = options.intervalMs ?? FRAME_INTERVAL_MS;
    this.#now = options.now ?? (() => performance.now());
    this.#sleep = options.sleep ?? sleep;
  }

  get sentCount(): number {
    return this.#sentCount;
  }

  /**
   * Sends all frames whose scheduled time (`start + k * intervalMs`) is due.
   */
  flushDue(
    nextFrame: (index: number) => Uint8Array | null,
    send: (frame: Uint8Array, index: number) => boolean | void,
  ): boolean {
    if (this.#startMs === null) {
      this.#startMs = this.#now();
    }
    const currentNow = this.#now();
    while (currentNow >= this.#startMs + this.#sentCount * this.#intervalMs) {
      const frame = nextFrame(this.#sentCount);
      if (frame === null) {
        return true;
      }
      const ok = send(frame, this.#sentCount);
      this.#sentCount += 1;
      if (ok === false) {
        return false;
      }
    }
    return true;
  }

  /**
   * Sleeps until the next frame (`start + sentCount * intervalMs`) is due.
   */
  async waitNext(): Promise<void> {
    if (this.#startMs === null) {
      this.#startMs = this.#now();
    }
    const dueAt = this.#startMs + this.#sentCount * this.#intervalMs;
    const waitMs = dueAt - this.#now();
    if (waitMs > 0) {
      await this.#sleep(waitMs);
    }
  }

  /**
   * Sends `frames` at `intervalMs` cadence against the pacer's absolute clock.
   */
  async sendAll(
    frames: readonly Uint8Array[],
    send: (frame: Uint8Array, index: number) => boolean | void,
  ): Promise<void> {
    const startOffset = this.#sentCount;
    const endOffset = startOffset + frames.length;
    while (this.#sentCount < endOffset) {
      const ok = this.flushDue(
        (idx) => (idx < endOffset ? (frames[idx - startOffset] ?? null) : null),
        send,
      );
      if (!ok || this.#sentCount >= endOffset) {
        break;
      }
      await this.waitNext();
    }
  }
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function round1(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return null;
  }
  return Math.round(value * 10) / 10;
}

function stripAudioBytes(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return `[${value.byteLength} bytes omitted]`;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripAudioBytes(item));
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    if (key === "pcm" || key === "pcm24k" || key === "frame") {
      continue;
    }
    out[key] = stripAudioBytes(val);
  }
  return out;
}

function samplesToPcm16Frames(
  samples: Int16Array,
  startSample: number,
  endSample: number,
): readonly Uint8Array[] {
  const clampedStart = Math.max(0, startSample);
  const clampedEnd = Math.min(samples.length, endSample);
  const frames: Uint8Array[] = [];
  for (let off = clampedStart; off < clampedEnd; off += SAMPLES_PER_FRAME) {
    const frame = new Uint8Array(MIC_FRAME_BYTES);
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const count = Math.min(SAMPLES_PER_FRAME, clampedEnd - off);
    for (let i = 0; i < count; i += 1) {
      view.setInt16(i * 2, samples[off + i] ?? 0, true);
    }
    frames.push(frame);
  }
  return frames;
}

function pcm24kChunksToWav(chunks: readonly Uint8Array[]): Uint8Array {
  let totalBytes = 0;
  for (const chunk of chunks) {
    totalBytes += chunk.byteLength;
  }
  const evenBytes = totalBytes & ~1;
  const combined = new Uint8Array(evenBytes);
  let offset = 0;
  for (const chunk of chunks) {
    const copyLen = Math.min(chunk.byteLength, evenBytes - offset);
    if (copyLen <= 0) {
      break;
    }
    combined.set(chunk.subarray(0, copyLen), offset);
    offset += copyLen;
  }
  const sampleCount = evenBytes / 2;
  const samples = new Int16Array(sampleCount);
  const view = new DataView(combined.buffer, combined.byteOffset, evenBytes);
  for (let i = 0; i < sampleCount; i += 1) {
    samples[i] = view.getInt16(i * 2, true);
  }
  return encodePcm16Wav(samples, SAMPLE_RATE_24K, 1);
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function buildRowFromTurnData(params: {
  readonly turnIndex: number;
  readonly turnId: number | null;
  readonly userText: string;
  readonly agentText: string;
  readonly toolCalls: ReadonlyArray<{
    readonly name: string;
    readonly args: unknown;
    readonly ok: boolean;
  }>;
  readonly ackSource: "clip" | "model" | null;
  readonly outcome: string;
  readonly metrics:
    | {
        readonly vad_end_ms: number | null;
        readonly stt_final_ms: number | null;
        readonly llm_first_token_ms: number | null;
        readonly first_sentence_ms: number | null;
        readonly tool_ms: number | null;
        readonly ack_audio_ms: number | null;
        readonly tts_first_audio_ms: number | null;
        readonly total_ms: number | null;
        readonly llm_provider: string | null;
      }
    | undefined;
}): TurnReportRow {
  return {
    turn: params.turnIndex,
    turn_id: params.turnId,
    user_text: params.userText,
    agent_text: params.agentText,
    tool_calls: params.toolCalls,
    ack_source: params.ackSource,
    outcome: params.outcome,
    vad_end_ms: round1(params.metrics?.vad_end_ms),
    stt_final_ms: round1(params.metrics?.stt_final_ms),
    llm_first_token_ms: round1(params.metrics?.llm_first_token_ms),
    first_sentence_ms: round1(params.metrics?.first_sentence_ms),
    tool_ms: round1(params.metrics?.tool_ms),
    ack_audio_ms: round1(params.metrics?.ack_audio_ms),
    tts_first_audio_ms: round1(params.metrics?.tts_first_audio_ms),
    total_ms: round1(params.metrics?.total_ms),
    llm_provider: params.metrics?.llm_provider ?? null,
  };
}

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2));
  const stepNum = cli.stepOverride ?? inferStageMixStep();

  const wavBytes = new Uint8Array(await readFile(FIXTURE_WAV));
  const parsedWav = parseWav(wavBytes);
  if (parsedWav.format !== "pcm16" || parsedWav.sampleRate !== SAMPLE_RATE_16K) {
    throw new Error(
      `Expected 16 kHz PCM16LE WAV at ${FIXTURE_WAV}, got ${parsedWav.sampleRate} Hz ${parsedWav.format}`,
    );
  }
  const int16Samples = parsedWav.samples as Int16Array;

  const labels = parseAudacityLabels(await readFile(FIXTURE_LABELS, "utf8"));
  const utterances: UtteranceSlice[] = labels.map((label) => {
    const startMs = Math.max(0, label.startMs - UTTERANCE_PRE_PAD_MS);
    const endMs = label.endMs + UTTERANCE_POST_PAD_MS;
    const startSample =
      Math.floor(startMs / FRAME_INTERVAL_MS) * SAMPLES_PER_FRAME;
    const endSample =
      Math.ceil(endMs / FRAME_INTERVAL_MS) * SAMPLES_PER_FRAME;
    return {
      index: label.index,
      labelText: label.text,
      startMs: label.startMs,
      endMs: label.endMs,
      pcm16Frames: samplesToPcm16Frames(int16Samples, startSample, endSample),
    };
  });

  const allFixtureFrames = samplesToPcm16Frames(
    int16Samples,
    0,
    Math.floor(int16Samples.length / SAMPLES_PER_FRAME) * SAMPLES_PER_FRAME,
  );
  const totalFramesForBudget = cli.fixtureTiming
    ? allFixtureFrames.length
    : utterances.reduce((sum, u) => sum + u.pcm16Frames.length, 0);
  const durationSec = (totalFramesForBudget * FRAME_INTERVAL_MS) / 1000;

  await mkdir(OUT_DIR, { recursive: true });
  const eventsPath = path.join(OUT_DIR, `smoke-events-${stepNum}.jsonl`);
  const eventsStream = createWriteStream(eventsPath, { encoding: "utf8" });

  console.log("=== Live Smoke Budget (pre-request) ===");
  console.log(
    JSON.stringify({
      fixture: "fixtures/audio/speech-normal.wav",
      mode: cli.fixtureTiming ? "fixture-timing" : "turn-aware",
      step: stepNum,
      sampleRate: parsedWav.sampleRate,
      frames640B: totalFramesForBudget,
      sttAudioSec: Number(durationSec.toFixed(2)),
      estimatedTurns: utterances.length,
      maxPlannedLlmRequests: utterances.length * 2,
      historyTokenBudgetPerRequest: HISTORY_TOKEN_CAP,
      estimatedMaxPromptTokens: utterances.length * HISTORY_TOKEN_CAP,
    }),
  );

  const runtimeLogs: RecordedRuntimeLog[] = [];
  let sessionHandle: AgentSessionHandle | null = null;

  const app = await buildApp({
    voiceMode: "agent",
    logger: {
      level: "debug",
      stream: {
        write(chunk: string) {
          let parsed: RecordedRuntimeLog;
          try {
            parsed = JSON.parse(chunk) as RecordedRuntimeLog;
          } catch {
            eventsStream.write(chunk);
            return;
          }
          const sanitized = stripAudioBytes(parsed) as RecordedRuntimeLog;
          runtimeLogs.push(sanitized);
          if (
            sanitized.msg === "reducer_event" ||
            sanitized.msg === "reducer_effect" ||
            sanitized.msg === "llm_prewarm" ||
            sanitized.msg === "llm_request_summary" ||
            sanitized.msg === "tts_turn_timing" ||
            (typeof sanitized.level === "number" && sanitized.level >= 40)
          ) {
            eventsStream.write(`${JSON.stringify(sanitized)}\n`);
          }
          if (typeof sanitized.level === "number" && sanitized.level >= 40) {
            console.log(JSON.stringify(sanitized));
          }
        },
      },
    },
    agentOptions: {
      onSessionCreated: (handle) => {
        sessionHandle = handle;
      },
    },
  });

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

    const jsonEvents: ServerJsonEvent[] = [];
    const errors: ServerJsonEvent[] = [];
    const userTextByTurn = new Map<number, string>();
    const agentSentencesByTurn = new Map<number, string[]>();
    const ackSourceByTurn = new Map<number, "clip" | "model">();
    const metricsByTurn = new Map<number, TurnMetricsEvent>();
    const pcmByWsTurn = new Map<number, Uint8Array[]>();
    const firstAudioAtByTurn = new Map<number, number>();
    const playbackDoneSent = new Set<number>();
    const playbackTasks: Promise<void>[] = [];
    let currentUtteranceAudioBucket: Uint8Array[] | null = null;
    let lastServerState = "IDLE";

    const waiters: Array<() => void> = [];
    const notifyWaiters = () => {
      for (const resolve of waiters.splice(0)) {
        resolve();
      }
    };

    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => {
      readyResolve = r;
    });
    let closeResolve!: () => void;
    const closePromise = new Promise<void>((r) => {
      closeResolve = r;
    });

    ws.on("message", (data: RawData, isBinary: boolean) => {
      const rxNow = performance.now();
      if (isBinary) {
        const { header, pcm24k } = decodeAgentAudioFrame(
          rawDataToUint8Array(data),
        );
        const list = pcmByWsTurn.get(header.turn_id) ?? [];
        list.push(pcm24k);
        pcmByWsTurn.set(header.turn_id, list);
        if (currentUtteranceAudioBucket) {
          currentUtteranceAudioBucket.push(pcm24k);
        }
        if (!firstAudioAtByTurn.has(header.turn_id)) {
          firstAudioAtByTurn.set(header.turn_id, rxNow);
        }
        return;
      }

      const ev = ServerJsonEventSchema.parse(JSON.parse(rawDataToUtf8(data)));
      jsonEvents.push(ev);

      if (ev.type === "session_ready") {
        readyResolve();
      } else if (ev.type === "state") {
        lastServerState = ev.state;
      } else if (ev.type === "transcript_final") {
        userTextByTurn.set(ev.turn_id, ev.text);
      } else if (ev.type === "agent_text") {
        const arr = agentSentencesByTurn.get(ev.turn_id) ?? [];
        arr.push(ev.text);
        agentSentencesByTurn.set(ev.turn_id, arr);
      } else if (ev.type === "audio_start" && ev.kind === "ack") {
        const hasModelAck = (agentSentencesByTurn.get(ev.turn_id)?.length ?? 0) > 0;
        ackSourceByTurn.set(ev.turn_id, hasModelAck ? "model" : "clip");
      } else if (ev.type === "turn_metrics") {
        metricsByTurn.set(ev.turn_id, ev);
      } else if (ev.type === "error") {
        errors.push(ev);
      } else if (ev.type === "agent_audio_end") {
        const firstAt = firstAudioAtByTurn.get(ev.turn_id) ?? rxNow;
        const playbackMs = ev.total_bytes / PCM_24K_BYTES_PER_MS;
        const targetDoneAt = firstAt + playbackMs;

        const task = (async () => {
          const delay = Math.max(0, targetDoneAt - performance.now());
          await sleep(delay);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: "playback_done",
                turn_id: ev.turn_id,
                played_ms: playbackMs,
              }),
            );
          }
          playbackDoneSent.add(ev.turn_id);
          notifyWaiters();
        })();
        playbackTasks.push(task);
      }

      notifyWaiters();
    });
    ws.once("close", () => {
      closeResolve();
      notifyWaiters();
    });

    ws.send(
      JSON.stringify({
        type: "session_start",
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
        protocol_version: 1,
      }),
    );
    await readyPromise;

    const sendWsFrame = (frame: Uint8Array): boolean => {
      if (ws.readyState !== WebSocket.OPEN) {
        return false;
      }
      ws.send(frame, { binary: true });
      return true;
    };

    const sendFramesRealtime = async (frames: readonly Uint8Array[]) => {
      const pacer = new AbsoluteFramePacer({ intervalMs: FRAME_INTERVAL_MS });
      await pacer.sendAll(frames, sendWsFrame);
    };

    const reportRows: TurnReportRow[] = [];

    if (cli.fixtureTiming) {
      await sendFramesRealtime(allFixtureFrames);
      await sleep(3_000);
      await Promise.all(playbackTasks);

      ws.send(JSON.stringify({ type: "end_call" }));
      await Promise.race([closePromise, sleep(2_000)]);
      if (ws.readyState === WebSocket.OPEN) {
        ws.close();
      }

      const store = sessionHandle!.turnStore;
      const seenTurnIds = new Set<number>();
      for (const m of store.metrics) {
        seenTurnIds.add(m.turn_id);
      }
      for (const t of store.turns) {
        if (t.kind === "reply") {
          seenTurnIds.add(t.turnId);
        }
      }
      const sortedTurnIds = Array.from(seenTurnIds).sort((a, b) => a - b);

      for (let i = 0; i < sortedTurnIds.length; i += 1) {
        const turnId = sortedTurnIds[i]!;
        const userRow = store.turns.find(
          (t) => t.turnId === turnId && t.role === "user",
        );
        const agentRow = store.turns.find(
          (t) => t.turnId === turnId && t.role === "agent",
        );
        const metricsRow = store.metrics.find((m) => m.turn_id === turnId);
        const wsMetrics = metricsByTurn.get(turnId);
        const toolCalls = store.toolCalls
          .filter((tc) => tc.turnId === turnId)
          .map((tc) => ({
            name: tc.name,
            args: safeJsonParse(tc.argsJson),
            ok: tc.ok,
          }));
        const wavOut = pcm24kChunksToWav(pcmByWsTurn.get(turnId) ?? []);
        await writeFile(
          path.join(OUT_DIR, `smoke-turn-${i + 1}.wav`),
          wavOut,
        );

        reportRows.push(
          buildRowFromTurnData({
            turnIndex: i + 1,
            turnId,
            userText: userTextByTurn.get(turnId) ?? userRow?.text ?? "",
            agentText:
              agentSentencesByTurn.get(turnId)?.join(" ") ??
              agentRow?.text ??
              "",
            toolCalls,
            ackSource: ackSourceByTurn.get(turnId) ?? null,
            outcome: metricsRow?.outcome ?? wsMetrics?.outcome ?? "discarded",
            metrics: metricsRow ?? wsMetrics,
          }),
        );
      }
    } else {
      const silencePaddingCount = Math.round(
        POST_PLAYBACK_SILENCE_MS / FRAME_INTERVAL_MS,
      );

      for (const utterance of utterances) {
        const logStartIdx = runtimeLogs.length;
        const eventStartIdx = jsonEvents.length;
        const audioBucket: Uint8Array[] = [];
        currentUtteranceAudioBucket = audioBucket;

        const pacer = new AbsoluteFramePacer({ intervalMs: FRAME_INTERVAL_MS });
        await pacer.sendAll(utterance.pcm16Frames, sendWsFrame);

        const waitStartedAt = performance.now();
        let timedOut = false;
        let sawSpeakingOrActive = false;
        let sawCaptureTurnId: number | null = null;
        let activePlaybackTurnId: number | null = null;

        while (true) {
          const st = sessionHandle!.runtime.state;
          if (st.captureTurnId !== null && sawCaptureTurnId === null) {
            sawCaptureTurnId = st.captureTurnId;
          }
          if (st.activeTurnId !== null) {
            sawSpeakingOrActive = true;
            activePlaybackTurnId = st.activeTurnId;
          }

          const newEndEvents = jsonEvents
            .slice(eventStartIdx)
            .filter((e) => e.type === "agent_audio_end");
          for (const endEv of newEndEvents) {
            if (endEv.type === "agent_audio_end") {
              activePlaybackTurnId = endEv.turn_id;
            }
          }

          const playbackSettled =
            activePlaybackTurnId !== null &&
            playbackDoneSent.has(activePlaybackTurnId) &&
            st.state === "LISTENING" &&
            lastServerState === "LISTENING" &&
            st.captureTurnId === null &&
            st.activeTurnId === null;

          const discardedAfterVad =
            !sawSpeakingOrActive &&
            sawCaptureTurnId !== null &&
            st.state === "LISTENING" &&
            st.captureTurnId === null &&
            st.activeTurnId === null &&
            !st.speechInProgress;

          if (playbackSettled || discardedAfterVad) {
            break;
          }

          if (performance.now() - waitStartedAt >= TURN_TIMEOUT_MS) {
            timedOut = true;
            break;
          }

          pacer.flushDue(() => ZERO_FRAME_640B, sendWsFrame);
          await pacer.waitNext();
        }

        if (timedOut) {
          currentUtteranceAudioBucket = null;
        }
        await Promise.all(playbackTasks);
        currentUtteranceAudioBucket = null;

        // Stream 1,000 ms of silence after turn playback finishes
        const postSilenceFrames = Array.from(
          { length: silencePaddingCount },
          () => ZERO_FRAME_640B,
        );
        await sendFramesRealtime(postSilenceFrames);

        const wavOut = pcm24kChunksToWav(audioBucket);
        await writeFile(
          path.join(OUT_DIR, `smoke-turn-${utterance.index}.wav`),
          wavOut,
        );

        const turnSliceEvents = jsonEvents.slice(eventStartIdx);
        const turnSliceLogs = runtimeLogs.slice(logStartIdx);
        const store = sessionHandle!.turnStore;

        const transcriptEv = turnSliceEvents.find(
          (e): e is Extract<ServerJsonEvent, { type: "transcript_final" }> =>
            e.type === "transcript_final",
        );
        const turnId = transcriptEv?.turn_id ?? sawCaptureTurnId ?? null;
        const userText = transcriptEv?.text ?? "";

        const agentTextEvs = turnSliceEvents.filter(
          (e): e is Extract<ServerJsonEvent, { type: "agent_text" }> =>
            e.type === "agent_text",
        );
        const agentText =
          agentTextEvs.length > 0
            ? agentTextEvs.map((e) => e.text).join(" ")
            : turnSliceLogs.some((l) => l.msg === "llm_empty")
              ? "[fallback clip]"
              : "";

        const toolCalls =
          turnId !== null
            ? store.toolCalls
                .filter((tc) => tc.turnId === turnId)
                .map((tc) => ({
                  name: tc.name,
                  args: safeJsonParse(tc.argsJson),
                  ok: tc.ok,
                }))
            : [];

        const metricsRow =
          turnId !== null
            ? store.metrics.find((m) => m.turn_id === turnId)
            : undefined;
        const wsMetrics =
          turnId !== null ? metricsByTurn.get(turnId) : undefined;

        const ackEv = turnSliceEvents.find(
          (e): e is Extract<ServerJsonEvent, { type: "audio_start" }> =>
            e.type === "audio_start" && e.kind === "ack",
        );
        const ackSource = ackEv
          ? ackSourceByTurn.get(ackEv.turn_id) ?? "clip"
          : null;

        const wasDiscarded =
          turnSliceLogs.some(
            (l) =>
              l.msg === "echo_discarded" || l.msg === "held_final_discarded",
          ) ||
          (turnId !== null && !metricsRow && !wsMetrics && !timedOut);

        const outcome = timedOut
          ? "timeout"
          : metricsRow?.outcome ??
            wsMetrics?.outcome ??
            (wasDiscarded ? "discarded" : "ok");

        reportRows.push(
          buildRowFromTurnData({
            turnIndex: utterance.index,
            turnId,
            userText,
            agentText,
            toolCalls,
            ackSource,
            outcome,
            metrics: metricsRow ?? wsMetrics,
          }),
        );
      }

      ws.send(JSON.stringify({ type: "end_call" }));
      await Promise.race([closePromise, sleep(2_000)]);
      if (ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
    }

    console.log("=== Per-Turn Stage Timings (DESIGN 5.2 / 6.2) ===");
    for (const row of reportRows) {
      console.log(JSON.stringify(row));
    }
    if (errors.length > 0) {
      console.log("Errors:", JSON.stringify(errors));
    }

    console.log(`session_id=${session_id}`);
    const persisted = (
      sessionHandle as AgentSessionHandle | null
    )?.turnRepository?.getSession(session_id);
    if (persisted) {
      console.log(
        `persisted: turns=${persisted.transcript.length} metrics=${persisted.metrics.length}`,
      );
    }
  } finally {
    await new Promise<void>((resolve) => eventsStream.end(() => resolve()));
    await app.close();
  }
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const selfPath = path.resolve(fileURLToPath(import.meta.url));
const isMain =
  process.platform === "win32"
    ? entryPath.toLowerCase() === selfPath.toLowerCase()
    : entryPath === selfPath;

if (isMain) {
  main().catch((err: unknown) => {
    console.error("Live smoke failed:", err);
    process.exit(1);
  });
}
