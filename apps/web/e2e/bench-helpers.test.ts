import { encodePcm16Wav, parseWav } from "@amadeus/audio";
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
});
