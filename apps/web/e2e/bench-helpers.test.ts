// @vitest-environment node
import { encodePcm16Wav, parseWav } from "@amadeus/audio";
import { GetSessionResponseSchema } from "@amadeus/protocol";
import { describe, expect, it } from "vitest";
import { buildPooledBenchReport, type BenchRunArtifact } from "../../server/src/metrics/bench-report.js";
import {
  BENCH_FAKE_MIC_TARGET_RATE,
  BENCH_INPUT_SAMPLE_RATE,
  assembleGapped48kWav,
  buildDocsLatencyReportMarkdown,
  parseBenchManifest,
  parseGroqQueueTimesFromLogs,
} from "./bench-helpers.js";

function makeValidManifestJson() {
  return {
    version: 1,
    voice: "aura-2-apollo-en",
    agentVoice: "aura-2-phoebe-en",
    sampleRate: 16_000,
    channels: 1,
    encoding: "pcm16le",
    leadSilenceMs: 2_000,
    clips: Array.from({ length: 20 }, (_, i) => {
      const idx = i + 1;
      const isTool = idx === 1 || idx === 4 || idx === 8 || idx === 13;
      return {
        index: idx,
        file: `line-${String(idx).padStart(2, "0")}.wav`,
        text: `Line ${idx}`,
        synthesisText: `Line ${idx}`,
        expectedClass: isTool ? "tool" : "plain",
        expectedOrderId: isTool ? "1042" : null,
        gapAfterMs: isTool ? 15_000 : 12_000,
        durationMs: 200,
      };
    }),
  };
}

describe("bench-helpers", () => {
  it("parses a 20-clip manifest and assembles a gapped 48 kHz mono WAV", async () => {
    const manifest = parseBenchManifest(makeValidManifestJson());
    expect(manifest.clips).toHaveLength(20);

    const toneSamples16k = new Int16Array(
      Math.round((200 * BENCH_INPUT_SAMPLE_RATE) / 1000),
    );
    for (let i = 0; i < toneSamples16k.length; i += 1) {
      toneSamples16k[i] = Math.round(
        5000 * Math.sin((2 * Math.PI * 440 * i) / BENCH_INPUT_SAMPLE_RATE),
      );
    }
    const clipWav = encodePcm16Wav(toneSamples16k, BENCH_INPUT_SAMPLE_RATE, 1);

    const { wavBytes, totalDurationMs } = await assembleGapped48kWav({
      manifest,
      readClipBytes: async () => clipWav,
    });

    const parsed = parseWav(wavBytes);
    expect(parsed.format).toBe("pcm16");
    expect(parsed.sampleRate).toBe(BENCH_FAKE_MIC_TARGET_RATE);
    expect(parsed.channels).toBe(1);
    // 2s lead + 20 * 0.2s clips + 16 * 12s + 4 * 15s = 2 + 4 + 192 + 60 = 258s
    expect(totalDurationMs).toBeCloseTo(258_000, 1);
    expect(parsed.durationMs).toBeGreaterThan(257_900);
    expect(parsed.durationMs).toBeLessThanOrEqual(258_000);
  });

  it("extracts Groq queue_time_ms per turn from Pino stdout logs", () => {
    const logs = [
      "not json",
      JSON.stringify({ level: 30, msg: "other", event: "tts_turn_timing" }),
      JSON.stringify({
        level: 30,
        event: "llm_request_summary",
        turnId: 1,
        purpose: "initial",
        groq_timings: { queue_time: 0.1575 },
      }),
      JSON.stringify({
        level: 30,
        event: "llm_request_summary",
        turnId: 1,
        purpose: "follow_up",
        groq_timings: { queue_time: 0.0489 },
      }),
      JSON.stringify({
        level: 30,
        event: "llm_request_summary",
        turnId: 2,
        purpose: "initial",
        groq_timings: { queue_time: 0.0554 },
      }),
    ].join("\n");

    const parsed = parseGroqQueueTimesFromLogs(logs);
    expect(parsed[1]).toEqual({
      initialMs: 157.5,
      followUpMs: 48.9,
      allMs: [157.5, 48.9],
    });
    expect(parsed[2]).toEqual({
      initialMs: 55.4,
      followUpMs: null,
      allMs: [55.4],
    });
  });

  it("renders docs/latency-report.md sections with synthesized voice note and known limits", () => {
    const manifest = parseBenchManifest(makeValidManifestJson());
    const artifact: BenchRunArtifact = {
      version: 1,
      runId: "run-1",
      timestampIso: "2026-12-07T15:00:00.000Z",
      sessionId: "00000000-0000-4000-8000-000000000001",
      endReason: "user_end_call",
      bargeInCount: 0,
      manifest,
      session: {
        session: {
          id: "00000000-0000-4000-8000-000000000001",
          started_at: 1000,
          ended_at: 2000,
          end_reason: "user_end_call",
          timezone: "UTC",
          config: {},
        },
        transcript: [],
        metrics: [],
        errors: [],
      },
      groqQueueTimesByTurn: {},
    };
    const pooled = buildPooledBenchReport([artifact]);
    const md = buildDocsLatencyReportMarkdown(pooled);
    expect(md).toContain("Synthesized user turns");
    expect(md).toContain("aura-2-apollo-en");
    expect(md).toContain("Known Limits");
    expect(md).toContain("tool execution plus follow-up LLM first token");
  });

  it("reads a stored artifact with no key summary as before (the field summary is optional)", () => {
    const manifest = parseBenchManifest(makeValidManifestJson());
    const artifact: BenchRunArtifact = {
      version: 1,
      runId: "run-old",
      timestampIso: "2026-12-09T09:46:22.658Z",
      sessionId: "00000000-0000-4000-8000-000000000002",
      endReason: "user_end_call",
      bargeInCount: 0,
      manifest,
      session: {
        session: {
          id: "00000000-0000-4000-8000-000000000002",
          started_at: 1000,
          ended_at: 9000,
          end_reason: "user_end_call",
          timezone: "UTC",
          config: {},
        },
        transcript: [],
        metrics: [
          {
            turn_id: 1,
            t0_seq: 100,
            vad_end_ms: 576,
            stt_final_ms: 120,
            llm_first_token_ms: 390,
            first_sentence_ms: 0,
            tool_ms: null,
            first_sentence_start_ms: null,
            tool_start_ms: null,
            ack_audio_ms: null,
            tts_first_audio_ms: 100,
            total_ms: 1190,
            total_client_ms: 1300,
            client_latency_source: "outputLatency",
            detect_to_stop_ms: null,
            llm_provider: "groq",
            outcome: "ok",
          },
        ],
        errors: [],
      },
      groqQueueTimesByTurn: {},
    };
    // The text of an artifact that pnpm bench wrote before the field summary existed.
    const stored = JSON.parse(JSON.stringify(artifact)) as BenchRunArtifact;
    expect("summary" in stored.session).toBe(false);

    const parsed = GetSessionResponseSchema.safeParse(stored.session);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect("summary" in parsed.data).toBe(false);
      expect(parsed.data).toEqual(stored.session);
    }

    const pooled = buildPooledBenchReport([stored]);
    expect(pooled.totalTurns).toBe(1);
    const withNullSummary: BenchRunArtifact = {
      ...stored,
      session: { ...stored.session, summary: null },
    };
    expect(buildPooledBenchReport([withNullSummary])).toEqual(pooled);
    expect(buildDocsLatencyReportMarkdown(buildPooledBenchReport([withNullSummary]))).toBe(
      buildDocsLatencyReportMarkdown(pooled),
    );
  });
});
