import type { GetSessionResponse } from "@amadeus/protocol";
import { describe, expect, it } from "vitest";
import {
  type BenchManifestInfo,
  type BenchRunArtifact,
  buildPooledBenchReport,
  computeQuantile,
  renderBenchRunMarkdown,
  renderPooledBenchMarkdown,
  summarizeBenchRun,
} from "./bench-report.js";

function makeManifest(): BenchManifestInfo {
  const clips = Array.from({ length: 20 }, (_, i) => {
    const idx = i + 1;
    const isTool = idx === 1 || idx === 4 || idx === 8 || idx === 13;
    const expectedOrderId =
      idx === 1 || idx === 13
        ? "1042"
        : idx === 4
          ? "1089"
          : idx === 8
            ? "451289"
            : null;
    return {
      index: idx,
      file: `line-${String(idx).padStart(2, "0")}.wav`,
      text: `Line ${idx}`,
      synthesisText: `Line ${idx}`,
      expectedClass: isTool ? ("tool" as const) : ("plain" as const),
      expectedOrderId,
      gapAfterMs: isTool ? 15_000 : 12_000,
      durationMs: 1200,
    };
  });
  return {
    version: 1,
    voice: "aura-2-apollo-en",
    agentVoice: "aura-2-phoebe-en",
    sampleRate: 16_000,
    channels: 1,
    encoding: "pcm16le",
    leadSilenceMs: 2_000,
    clips,
  };
}

function makeSession(options: {
  readonly turnCount?: number;
  readonly overrideTurns?: Readonly<
    Record<
      number,
      {
        readonly outcome?: GetSessionResponse["metrics"][number]["outcome"];
        readonly interrupted?: boolean;
        readonly toolCalls?: GetSessionResponse["transcript"][number]["tool_calls"];
        readonly totalMs?: number;
        readonly totalClientMs?: number;
        readonly llmProvider?: string;
      }
    >
  >;
  readonly errors?: GetSessionResponse["errors"];
} = {}): GetSessionResponse {
  const count = options.turnCount ?? 20;
  const manifest = makeManifest();
  const transcript: GetSessionResponse["transcript"] = [];
  const metrics: GetSessionResponse["metrics"] = [];

  for (let i = 0; i < count; i += 1) {
    const turnId = i + 1;
    const clip = manifest.clips[i]!;
    const ov = options.overrideTurns?.[turnId];
    const defaultToolCalls =
      clip.expectedClass === "tool"
        ? [
            {
              name: "get_order_status",
              args: { order_id: clip.expectedOrderId },
              result: { found: true, order_id: clip.expectedOrderId },
              ok: true,
              duration_ms: 1.2,
            },
          ]
        : [];
    const toolCalls = ov?.toolCalls ?? defaultToolCalls;
    const isTool = toolCalls.length > 0;
    const interrupted = ov?.interrupted ?? false;

    transcript.push({
      turn_id: turnId,
      role: "user",
      kind: "reply",
      text: clip.text,
      spoken_text: null,
      played_ms: null,
      interrupted: false,
      heard_estimated: false,
      tool_calls: [],
      created_at: 1000 + turnId * 100,
    });
    transcript.push({
      turn_id: turnId,
      role: "agent",
      kind: "reply",
      text: `Reply ${turnId}`,
      spoken_text: `Reply ${turnId}`,
      played_ms: 2000,
      interrupted,
      heard_estimated: false,
      tool_calls: toolCalls,
      created_at: 1050 + turnId * 100,
    });

    metrics.push({
      turn_id: turnId,
      t0_seq: 100 + turnId,
      vad_end_ms: 576,
      stt_final_ms: 80 + turnId,
      llm_first_token_ms: 190 + turnId * 2,
      first_sentence_ms: 25,
      tool_ms: isTool ? 240 + turnId : null,
      ack_audio_ms: isTool ? 820 + turnId : null,
      tts_first_audio_ms: 105,
      total_ms: ov?.totalMs ?? (isTool ? 1200 + turnId : 950 + turnId),
      total_client_ms:
        ov?.totalClientMs ?? (isTool ? 1260 + turnId : 1010 + turnId),
      client_latency_source: "outputLatency",
      detect_to_stop_ms: interrupted ? 0.5 : null,
      llm_provider: ov?.llmProvider ?? "groq:qwen/qwen3.8-27b",
      outcome: ov?.outcome ?? "ok",
    });
  }

  return {
    session: {
      id: "00000000-0000-4000-8000-000000000001",
      started_at: 1000,
      ended_at: 5000,
      end_reason: "user_end_call",
      timezone: "UTC",
      config: {},
    },
    transcript,
    metrics,
    errors: options.errors ?? [],
  };
}

function makeArtifact(
  runId: string,
  session: GetSessionResponse,
  bargeInCount = 0,
): BenchRunArtifact {
  const queueTimes: Record<
    number,
    { initialMs: number | null; followUpMs: number | null; allMs: number[] }
  > = {};
  for (const m of session.metrics) {
    queueTimes[m.turn_id] = {
      initialMs: 50 + m.turn_id,
      followUpMs: m.tool_ms !== null ? 45 : null,
      allMs: m.tool_ms !== null ? [50 + m.turn_id, 45] : [50 + m.turn_id],
    };
  }
  return {
    version: 1,
    runId,
    timestampIso: "2026-12-07T15:00:00.000Z",
    sessionId: session.session.id,
    endReason: session.session.end_reason,
    bargeInCount,
    manifest: makeManifest(),
    session,
    groqQueueTimesByTurn: queueTimes,
  };
}

describe("bench-report", () => {
  it("computes linear-interpolated median and p90 quantiles", () => {
    expect(computeQuantile([], 0.5)).toBeNull();
    expect(computeQuantile([42], 0.9)).toBe(42);
    expect(computeQuantile([10, 20, 30, 40], 0.5)).toBe(25);
    expect(computeQuantile([10, 20, 30, 40, 50], 0.9)).toBe(46);
  });

  it("classifies turns by actual tool_calls, flags mismatches, and counts failovers without failing the run", () => {
    const session = makeSession({
      overrideTurns: {
        // Turn 2 was labeled plain, but model called get_order_status
        2: {
          toolCalls: [
            {
              name: "get_order_status",
              args: { order_id: "1042" },
              result: { found: true },
              ok: true,
              duration_ms: 1.1,
            },
          ],
          totalMs: 1300,
          totalClientMs: 1360,
        },
        // Turn 4 expected 1089, model called with wrong order id 9999
        4: {
          toolCalls: [
            {
              name: "get_order_status",
              args: { order_id: "9999" },
              result: { found: false },
              ok: true,
              duration_ms: 1.0,
            },
          ],
          llmProvider: "groq:openai/gpt-oss-120b",
        },
      },
      errors: [
        {
          turn_id: 4,
          stage: "llm",
          code: "llm_timeout",
          message: "failover to openai/gpt-oss-120b",
          recoverable: true,
          at: 2000,
        },
      ],
    });

    const summary = summarizeBenchRun(makeArtifact("run-1", session));
    expect(summary.status).toBe("PASS");
    expect(summary.plain.count).toBe(15);
    expect(summary.tool.count).toBe(5);
    expect(summary.classMismatches.map((t) => t.turnId)).toEqual([2]);
    expect(summary.orderIdMismatches.map((t) => t.turnId)).toEqual([2, 4]);
    expect(summary.errors.failovers).toBe(1);
    expect(summary.llmProviderCounts).toEqual({
      "groq:qwen/qwen3.8-27b": 19,
      "groq:openai/gpt-oss-120b": 1,
    });

    const md = renderBenchRunMarkdown(summary);
    expect(md).toContain("`tool_ms` (tool exec + follow-up LLM TTFT)");
    expect(md).toContain("ack_audio_ms");
    expect(md).toContain("class_mismatch");
    expect(md).toContain("order_id_mismatch");
  });

  it("marks runs FAILED on fewer than 20 turns, barge-in, or non-ok outcome without dropping turns", () => {
    const shortRun = summarizeBenchRun(
      makeArtifact("short", makeSession({ turnCount: 19 })),
    );
    expect(shortRun.status).toBe("FAILED");
    expect(shortRun.turnCount).toBe(19);
    expect(shortRun.failureReasons[0]).toContain("Expected 20 turns, got 19");

    const bargeInRun = summarizeBenchRun(
      makeArtifact(
        "barge",
        makeSession({
          overrideTurns: {
            7: { outcome: "interrupted", interrupted: true },
          },
        }),
        1,
      ),
    );
    expect(bargeInRun.status).toBe("FAILED");
    expect(bargeInRun.nonOkTurns).toHaveLength(1);
    expect(bargeInRun.turns).toHaveLength(20);

    const fallbackRun = summarizeBenchRun(
      makeArtifact(
        "fb",
        makeSession({
          overrideTurns: { 10: { outcome: "fallback", totalMs: 3600 } },
        }),
      ),
    );
    expect(fallbackRun.status).toBe("FAILED");
    expect(fallbackRun.nonOkTurns.map((t) => t.turnId)).toEqual([10]);

    const pooled = buildPooledBenchReport([
      makeArtifact("run-1", makeSession()),
      makeArtifact(
        "run-2",
        makeSession({
          overrideTurns: { 10: { outcome: "fallback", totalMs: 3600 } },
        }),
      ),
      makeArtifact("run-3", makeSession()),
    ]);
    expect(pooled.totalTurns).toBe(60);
    expect(pooled.passedRuns).toBe(2);
    expect(pooled.failedRuns).toBe(1);
    const pooledMd = renderPooledBenchMarkdown(pooled);
    expect(pooledMd).toContain("Pooled Results (n=60 turns across 3 runs)");
    expect(pooledMd).toContain("outcome=fallback");
  });
});
