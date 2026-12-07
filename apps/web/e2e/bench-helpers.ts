import {
  createResampler,
  encodePcm16Wav,
  float32ToInt16,
  int16ToFloat32,
  parseWav,
} from "@amadeus/audio";
import {
  type BenchManifestInfo,
  type PooledBenchSummary,
  type TurnGroqQueueTimes,
  renderPooledBenchMarkdown,
} from "../../server/src/metrics/bench-report.js";

export const BENCH_INPUT_SAMPLE_RATE = 16_000;
export const BENCH_FAKE_MIC_TARGET_RATE = 48_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validates and parses the 20-turn bench fixture manifest.json payload.
 */
export function parseBenchManifest(raw: unknown): BenchManifestInfo {
  if (!isRecord(raw)) {
    throw new Error("Invalid bench manifest: expected object");
  }
  if (raw.version !== 1) {
    throw new Error(`Unsupported bench manifest version: ${String(raw.version)}`);
  }
  if (raw.sampleRate !== BENCH_INPUT_SAMPLE_RATE || raw.channels !== 1) {
    throw new Error(
      `Expected 16 kHz mono manifest, got sampleRate=${String(raw.sampleRate)} channels=${String(raw.channels)}`,
    );
  }
  if (!Array.isArray(raw.clips) || raw.clips.length !== 20) {
    throw new Error(
      `Expected 20 clips in bench manifest, got ${Array.isArray(raw.clips) ? raw.clips.length : "non-array"}`,
    );
  }

  const clips = raw.clips.map((entry, idx) => {
    if (!isRecord(entry)) {
      throw new Error(`Invalid clip at index ${idx}`);
    }
    if (
      typeof entry.index !== "number" ||
      typeof entry.file !== "string" ||
      typeof entry.text !== "string" ||
      typeof entry.synthesisText !== "string" ||
      (entry.expectedClass !== "plain" && entry.expectedClass !== "tool") ||
      (entry.expectedOrderId !== null &&
        typeof entry.expectedOrderId !== "string") ||
      typeof entry.gapAfterMs !== "number" ||
      typeof entry.durationMs !== "number"
    ) {
      throw new Error(`Malformed clip fields at index ${idx}`);
    }
    const expectedClass =
      entry.expectedClass === "tool" ? ("tool" as const) : ("plain" as const);
    return {
      index: entry.index,
      file: entry.file,
      text: entry.text,
      synthesisText: entry.synthesisText,
      expectedClass,
      expectedOrderId: entry.expectedOrderId,
      gapAfterMs: entry.gapAfterMs,
      durationMs: entry.durationMs,
    };
  });

  if (
    typeof raw.voice !== "string" ||
    typeof raw.agentVoice !== "string" ||
    typeof raw.encoding !== "string" ||
    typeof raw.leadSilenceMs !== "number"
  ) {
    throw new Error("Missing top-level fields in bench manifest");
  }

  return {
    version: raw.version,
    voice: raw.voice,
    agentVoice: raw.agentVoice,
    sampleRate: raw.sampleRate,
    channels: raw.channels,
    encoding: raw.encoding,
    leadSilenceMs: raw.leadSilenceMs,
    clips,
  };
}

function makeZeroFloat32(sampleCount: number): Float32Array {
  return new Float32Array(Math.max(0, sampleCount));
}

/**
 * Builds the composite gapped 48 kHz mono PCM16LE WAV in memory from the 20 trimmed 16 kHz clips.
 */
export async function assembleGapped48kWav(options: {
  readonly manifest: BenchManifestInfo;
  readonly readClipBytes: (file: string) => Promise<Uint8Array>;
}): Promise<{
  readonly wavBytes: Uint8Array;
  readonly totalDurationMs: number;
}> {
  const { manifest, readClipBytes } = options;
  const resampler = createResampler({
    inputRate: BENCH_INPUT_SAMPLE_RATE,
    outputRate: BENCH_FAKE_MIC_TARGET_RATE,
  });

  const chunks48k: Int16Array[] = [];
  const pushFloat16k = (samples: Float32Array): void => {
    if (samples.length === 0) {
      return;
    }
    const out48k = resampler.process(samples);
    if (out48k.length > 0) {
      chunks48k.push(float32ToInt16(out48k));
    }
  };

  let total16kSamples = 0;
  const leadSamples = Math.round(
    (manifest.leadSilenceMs * BENCH_INPUT_SAMPLE_RATE) / 1000,
  );
  pushFloat16k(makeZeroFloat32(leadSamples));
  total16kSamples += leadSamples;

  for (const clip of manifest.clips) {
    const rawWav = await readClipBytes(clip.file);
    const parsed = parseWav(rawWav);
    if (
      parsed.format !== "pcm16" ||
      parsed.sampleRate !== BENCH_INPUT_SAMPLE_RATE ||
      parsed.channels !== 1 ||
      !(parsed.samples instanceof Int16Array)
    ) {
      throw new Error(
        `Expected 16 kHz mono PCM16 WAV for ${clip.file}, got ${parsed.sampleRate} Hz ch=${parsed.channels} fmt=${parsed.format}`,
      );
    }

    const clipFloat = int16ToFloat32(parsed.samples);
    pushFloat16k(clipFloat);
    total16kSamples += parsed.samples.length;

    const gapSamples = Math.round(
      (clip.gapAfterMs * BENCH_INPUT_SAMPLE_RATE) / 1000,
    );
    pushFloat16k(makeZeroFloat32(gapSamples));
    total16kSamples += gapSamples;
  }

  return {
    wavBytes: encodePcm16Wav(chunks48k, BENCH_FAKE_MIC_TARGET_RATE, 1),
    totalDurationMs: (total16kSamples / BENCH_INPUT_SAMPLE_RATE) * 1000,
  };
}

/**
 * Extracts per-turn Groq queue_time_ms values from Pino stdout JSON lines.
 */
export function parseGroqQueueTimesFromLogs(
  stdoutText: string,
): Record<number, TurnGroqQueueTimes> {
  const byTurn = new Map<
    number,
    { initialMs: number | null; followUpMs: number | null; allMs: number[] }
  >();

  for (const rawLine of stdoutText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || parsed.event !== "llm_request_summary") {
      continue;
    }
    if (typeof parsed.turnId !== "number" || !Number.isInteger(parsed.turnId)) {
      continue;
    }
    if (!isRecord(parsed.groq_timings)) {
      continue;
    }
    const queueSec = parsed.groq_timings.queue_time;
    if (typeof queueSec !== "number" || !Number.isFinite(queueSec)) {
      continue;
    }
    const queueMs = Math.round(queueSec * 1000 * 10) / 10;
    const entry = byTurn.get(parsed.turnId) ?? {
      initialMs: null,
      followUpMs: null,
      allMs: [],
    };
    entry.allMs.push(queueMs);

    const purpose = typeof parsed.purpose === "string" ? parsed.purpose : null;
    if (purpose === "follow_up") {
      entry.followUpMs = queueMs;
    } else if (entry.initialMs === null) {
      entry.initialMs = queueMs;
    }
    byTurn.set(parsed.turnId, entry);
  }

  const out: Record<number, TurnGroqQueueTimes> = {};
  for (const [turnId, val] of byTurn) {
    out[turnId] = val;
  }
  return out;
}

/**
 * Formats a UTC ISO timestamp safe for artifact filenames.
 */
export function formatBenchTimestamp(date: Date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

/**
 * Builds the complete docs/latency-report.md document from pooled runs.
 */
export function buildDocsLatencyReportMarkdown(
  pooled: PooledBenchSummary,
): string {
  const lines: string[] = [
    "# Voice Agent Latency Report",
    "",
    "## Method & Fixture",
    "",
    "- **Harness:** Headless Chromium via `apps/web/e2e/bench.e2e.ts` with `--use-file-for-fake-audio-capture=<wav>%noloop` against the real-adapter server (`VOICE_ADAPTERS=real`, Silero VAD v6.3, Deepgram Nova-3 STT, Groq LLM failover chain starting at `qwen/qwen3.8-27b`, Deepgram Aura-2 TTS `aura-2-phoebe-en`).",
    "- **Synthesized user turns:** All 20 user turns are scripted support conversation lines synthesized with Deepgram Aura-2 (`aura-2-apollo-en`), trimmed and stored as 16 kHz mono PCM16LE clips under `fixtures/audio/bench-20turns/`.",
    "- **Turn mix & gaps:** 16 plain turns (12 s trailing silence) and 4 `get_order_status` tool turns (15 s trailing silence, order IDs `1042`, `1089`, `451289`, and `1042`), preceded by 2 s lead silence. Tool vs plain classification uses actual `tool_calls` from `GET /sessions/:id`.",
    "- **Metric definitions (`DESIGN.md` §5.1–5.2):**",
    "  - `total_ms` (server): `t1_server - t0_server` to the first real-reply `agent_audio` frame (`audio_start { kind: \"reply\" }`), excluding the `" + '"One moment"' + "` ack clip.",
    "  - `total_client_ms` (client): `t1_client - t0_client` including `AudioContext.outputLatency` (or `baseLatency`), measured on the client clock via `t0_seq`.",
    "  - `ack_audio_ms`: reported as a separate column on tool turns (`t_ack_clip_sent - t0_server`).",
    "  - `tool_ms`: named per `DESIGN.md` §5.2 as tool execution plus follow-up LLM first token (`t_followup_llm_ready - t_tool_call_complete`, with local `t_exec` also in `tool_calls[].duration_ms`).",
    "  - `groq_queue_time_ms`: extracted from server `llm_request_summary` logs (`groq_timings.queue_time`).",
    "",
    renderPooledBenchMarkdown(pooled),
    "",
    "## Known Limits",
    "",
    "- **Synthesized user voice:** User turns come from Deepgram Aura-2 (`aura-2-apollo-en`) rather than live human microphones; pacing, acoustics, and disfluencies differ from real callers.",
    "- **Free-tier Groq queue variance:** Groq free-tier limits (`30 RPM`, `8,000 TPM` per model) and load produce queue times from `~50 ms` up to `>10 s`, which can trigger the `2,000 ms` `llm_first_token` failover.",
    "- **Tool turns wait behind the ack clip:** On tool turns, the server plays the pre-rendered `" + '"One moment"' + "` clip (`~746 ms`) before streaming the reply audio, so client-perceived time to the real reply reflects both the follow-up LLM call and ack clip playback.",
    "",
  ];
  return lines.join("\n");
}
