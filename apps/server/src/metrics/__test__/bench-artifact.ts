import type { GetSessionResponse } from "@amadeus/protocol";
import type { BenchManifestInfo, BenchRunArtifact } from "../bench-report.js";

export function makeManifest(): BenchManifestInfo {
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

export function makeSession(options: {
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
      first_sentence_start_ms: null,
      tool_start_ms: null,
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

export function makeArtifact(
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
