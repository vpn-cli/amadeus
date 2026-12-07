import type {
  ClientLatencySource,
  GetSessionResponse,
  TranscriptToolCall,
  TurnOutcome,
} from "@amadeus/protocol";

export type BenchTurnClass = "plain" | "tool";

export interface BenchManifestClipInfo {
  readonly index: number;
  readonly file: string;
  readonly text: string;
  readonly synthesisText: string;
  readonly expectedClass: BenchTurnClass;
  readonly expectedOrderId: string | null;
  readonly gapAfterMs: number;
  readonly durationMs: number;
}

export interface BenchManifestInfo {
  readonly version: number;
  readonly voice: string;
  readonly agentVoice: string;
  readonly sampleRate: number;
  readonly channels: number;
  readonly encoding: string;
  readonly leadSilenceMs: number;
  readonly clips: readonly BenchManifestClipInfo[];
}

export interface TurnGroqQueueTimes {
  readonly initialMs: number | null;
  readonly followUpMs: number | null;
  readonly allMs: readonly number[];
}

export interface BenchRunArtifact {
  readonly version: 1;
  readonly runId: string;
  readonly timestampIso: string;
  readonly sessionId: string;
  readonly endReason: string | null;
  readonly bargeInCount: number;
  readonly manifest: BenchManifestInfo;
  readonly session: GetSessionResponse;
  readonly groqQueueTimesByTurn: Readonly<Record<number, TurnGroqQueueTimes>>;
}

export interface BenchTurnRecord {
  readonly runId: string;
  readonly index: number;
  readonly turnId: number;
  readonly expectedClass: BenchTurnClass | null;
  readonly actualClass: BenchTurnClass;
  readonly classMismatch: boolean;
  readonly expectedOrderId: string | null;
  readonly actualOrderIds: readonly string[];
  readonly orderIdMismatch: boolean;
  readonly userText: string;
  readonly agentText: string;
  readonly outcome: TurnOutcome;
  readonly interrupted: boolean;
  readonly llmProvider: string | null;
  readonly clientLatencySource: ClientLatencySource | null;
  readonly vadEndMs: number | null;
  readonly sttFinalMs: number | null;
  readonly llmFirstTokenMs: number | null;
  readonly firstSentenceMs: number | null;
  readonly toolMs: number | null;
  readonly ackAudioMs: number | null;
  readonly ttsFirstAudioMs: number | null;
  readonly totalMs: number | null;
  readonly totalClientMs: number | null;
  readonly groqQueueTimeMs: number | null;
}

export interface StageStats {
  readonly n: number;
  readonly median: number | null;
  readonly p90: number | null;
}

export interface SliceSummary {
  readonly count: number;
  readonly vad_end_ms: StageStats;
  readonly stt_final_ms: StageStats;
  readonly llm_first_token_ms: StageStats;
  readonly first_sentence_ms: StageStats;
  readonly tool_ms: StageStats;
  readonly ack_audio_ms: StageStats;
  readonly tts_first_audio_ms: StageStats;
  readonly total_ms: StageStats;
  readonly total_client_ms: StageStats;
  readonly groq_queue_time_ms: StageStats;
}

export interface BenchErrorCounts {
  readonly total: number;
  readonly recoverable: number;
  readonly fatal: number;
  readonly failovers: number;
  readonly retries: number;
  readonly byCode: Readonly<Record<string, number>>;
}

export interface BenchRunSummary {
  readonly runId: string;
  readonly timestampIso: string;
  readonly sessionId: string;
  readonly status: "PASS" | "FAILED";
  readonly failureReasons: readonly string[];
  readonly turnCount: number;
  readonly okCount: number;
  readonly nonOkTurns: readonly BenchTurnRecord[];
  readonly bargeInCount: number;
  readonly classMismatches: readonly BenchTurnRecord[];
  readonly orderIdMismatches: readonly BenchTurnRecord[];
  readonly turns: readonly BenchTurnRecord[];
  readonly all: SliceSummary;
  readonly plain: SliceSummary;
  readonly tool: SliceSummary;
  readonly llmProviderCounts: Readonly<Record<string, number>>;
  readonly clientLatencySourceCounts: Readonly<Record<string, number>>;
  readonly errors: BenchErrorCounts;
}

export interface PooledBenchSummary {
  readonly runs: readonly BenchRunSummary[];
  readonly passedRuns: number;
  readonly failedRuns: number;
  readonly totalTurns: number;
  readonly all: SliceSummary;
  readonly plain: SliceSummary;
  readonly tool: SliceSummary;
  readonly llmProviderCounts: Readonly<Record<string, number>>;
  readonly clientLatencySourceCounts: Readonly<Record<string, number>>;
  readonly errors: BenchErrorCounts;
  readonly classMismatches: readonly BenchTurnRecord[];
  readonly orderIdMismatches: readonly BenchTurnRecord[];
  readonly nonOkTurns: readonly BenchTurnRecord[];
}

const EXPECTED_BENCH_TURNS = 20;
const HEADLINE_TARGET_MS = 1500;

/**
 * Computes a linear-interpolated quantile over non-null finite numbers.
 */
export function computeQuantile(
  values: readonly number[],
  p: number,
): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) {
    return sorted[0]!;
  }
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  return sorted[lo]! * (1 - frac) + sorted[hi]! * frac;
}

function summarizeNumbers(values: readonly (number | null)[]): StageStats {
  const valid = values.filter(
    (v): v is number => v !== null && Number.isFinite(v),
  );
  return {
    n: valid.length,
    median: computeQuantile(valid, 0.5),
    p90: computeQuantile(valid, 0.9),
  };
}

function summarizeSlice(turns: readonly BenchTurnRecord[]): SliceSummary {
  return {
    count: turns.length,
    vad_end_ms: summarizeNumbers(turns.map((t) => t.vadEndMs)),
    stt_final_ms: summarizeNumbers(turns.map((t) => t.sttFinalMs)),
    llm_first_token_ms: summarizeNumbers(turns.map((t) => t.llmFirstTokenMs)),
    first_sentence_ms: summarizeNumbers(turns.map((t) => t.firstSentenceMs)),
    tool_ms: summarizeNumbers(turns.map((t) => t.toolMs)),
    ack_audio_ms: summarizeNumbers(turns.map((t) => t.ackAudioMs)),
    tts_first_audio_ms: summarizeNumbers(turns.map((t) => t.ttsFirstAudioMs)),
    total_ms: summarizeNumbers(turns.map((t) => t.totalMs)),
    total_client_ms: summarizeNumbers(turns.map((t) => t.totalClientMs)),
    groq_queue_time_ms: summarizeNumbers(turns.map((t) => t.groqQueueTimeMs)),
  };
}

function extractOrderIdFromToolCall(tc: TranscriptToolCall): string | null {
  if (tc.name !== "get_order_status" || tc.args === null || typeof tc.args !== "object") {
    return null;
  }
  const raw = (tc.args as Record<string, unknown>).order_id;
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.replace(/^#/, "").trim();
  return trimmed.length > 0 ? trimmed : null;
}

function summarizeErrors(
  errorsList: GetSessionResponse["errors"],
): BenchErrorCounts {
  let recoverable = 0;
  let fatal = 0;
  let failovers = 0;
  let retries = 0;
  const byCode: Record<string, number> = {};

  for (const err of errorsList) {
    if (err.recoverable) {
      recoverable += 1;
    } else {
      fatal += 1;
    }
    if (err.stage === "llm") {
      if (/\bfailover\b/i.test(err.message)) {
        failovers += 1;
      } else if (/\bretry\b/i.test(err.message)) {
        retries += 1;
      }
    }
    const key = `${err.stage}:${err.code}`;
    byCode[key] = (byCode[key] ?? 0) + 1;
  }

  return {
    total: errorsList.length,
    recoverable,
    fatal,
    failovers,
    retries,
    byCode,
  };
}

function countByKey(items: readonly (string | null)[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) {
    const key = item ?? "null";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function mergeCounts(
  list: readonly Readonly<Record<string, number>>[],
): Record<string, number> {
  const merged: Record<string, number> = {};
  for (const item of list) {
    for (const [key, val] of Object.entries(item)) {
      merged[key] = (merged[key] ?? 0) + val;
    }
  }
  return merged;
}

/**
 * Evaluates a single 20-turn bench artifact using GET /sessions/:id actual tool calls.
 */
export function summarizeBenchRun(artifact: BenchRunArtifact): BenchRunSummary {
  const { session, manifest } = artifact;
  const userByTurn = new Map<
    number,
    GetSessionResponse["transcript"][number]
  >();
  const agentByTurn = new Map<
    number,
    GetSessionResponse["transcript"][number]
  >();

  for (const item of session.transcript) {
    if (item.role === "user") {
      userByTurn.set(item.turn_id, item);
    } else if (item.role === "agent" && item.kind === "reply") {
      agentByTurn.set(item.turn_id, item);
    }
  }

  const turns: BenchTurnRecord[] = session.metrics.map((m, idx) => {
    const clip = manifest.clips[idx] ?? null;
    const userItem = userByTurn.get(m.turn_id);
    const agentItem = agentByTurn.get(m.turn_id);
    const toolCalls = agentItem?.tool_calls ?? userItem?.tool_calls ?? [];

    const actualClass: BenchTurnClass = toolCalls.length > 0 ? "tool" : "plain";
    const expectedClass = clip?.expectedClass ?? null;
    const classMismatch =
      expectedClass !== null && actualClass !== expectedClass;

    const actualOrderIds = toolCalls
      .map(extractOrderIdFromToolCall)
      .filter((id): id is string => id !== null);
    const expectedOrderId = clip?.expectedOrderId ?? null;
    const orderIdMismatch =
      expectedOrderId !== null
        ? !actualOrderIds.includes(expectedOrderId)
        : actualOrderIds.length > 0;

    const queueEntry = artifact.groqQueueTimesByTurn[m.turn_id];
    const groqQueueTimeMs = queueEntry?.initialMs ?? null;

    return {
      runId: artifact.runId,
      index: idx + 1,
      turnId: m.turn_id,
      expectedClass,
      actualClass,
      classMismatch,
      expectedOrderId,
      actualOrderIds,
      orderIdMismatch,
      userText: userItem?.text ?? "",
      agentText: agentItem?.text ?? "",
      outcome: m.outcome,
      interrupted:
        Boolean(agentItem?.interrupted) || m.outcome === "interrupted",
      llmProvider: m.llm_provider,
      clientLatencySource: m.client_latency_source,
      vadEndMs: m.vad_end_ms,
      sttFinalMs: m.stt_final_ms,
      llmFirstTokenMs: m.llm_first_token_ms,
      firstSentenceMs: m.first_sentence_ms,
      toolMs: m.tool_ms,
      ackAudioMs: m.ack_audio_ms,
      ttsFirstAudioMs: m.tts_first_audio_ms,
      totalMs: m.total_ms,
      totalClientMs: m.total_client_ms,
      groqQueueTimeMs,
    };
  });

  const nonOkTurns = turns.filter((t) => t.outcome !== "ok");
  const okCount = turns.length - nonOkTurns.length;
  const transcriptInterruptedCount = session.transcript.filter(
    (t) => t.interrupted,
  ).length;
  const interruptedTurnsCount = turns.filter((t) => t.interrupted).length;
  const effectiveBargeInCount = Math.max(
    artifact.bargeInCount,
    transcriptInterruptedCount,
    interruptedTurnsCount,
  );

  const failureReasons: string[] = [];
  if (turns.length < EXPECTED_BENCH_TURNS) {
    failureReasons.push(
      `Expected ${EXPECTED_BENCH_TURNS} turns, got ${turns.length}`,
    );
  }
  if (effectiveBargeInCount > 0) {
    failureReasons.push(`Detected ${effectiveBargeInCount} barge-in event(s)`);
  }
  if (nonOkTurns.length > 0) {
    const outcomes = nonOkTurns
      .map((t) => `t${t.turnId}=${t.outcome}`)
      .join(", ");
    failureReasons.push(`Non-ok turn outcomes: ${outcomes}`);
  }

  const plainTurns = turns.filter((t) => t.actualClass === "plain");
  const toolTurns = turns.filter((t) => t.actualClass === "tool");

  return {
    runId: artifact.runId,
    timestampIso: artifact.timestampIso,
    sessionId: artifact.sessionId,
    status: failureReasons.length === 0 ? "PASS" : "FAILED",
    failureReasons,
    turnCount: turns.length,
    okCount,
    nonOkTurns,
    bargeInCount: effectiveBargeInCount,
    classMismatches: turns.filter((t) => t.classMismatch),
    orderIdMismatches: turns.filter((t) => t.orderIdMismatch),
    turns,
    all: summarizeSlice(turns),
    plain: summarizeSlice(plainTurns),
    tool: summarizeSlice(toolTurns),
    llmProviderCounts: countByKey(turns.map((t) => t.llmProvider)),
    clientLatencySourceCounts: countByKey(
      turns.map((t) => t.clientLatencySource),
    ),
    errors: summarizeErrors(session.errors),
  };
}

/**
 * Pools multiple 20-turn bench run artifacts without dropping failed runs.
 */
export function buildPooledBenchReport(
  artifacts: readonly BenchRunArtifact[],
): PooledBenchSummary {
  const runs = artifacts.map(summarizeBenchRun);
  const allTurns = runs.flatMap((r) => r.turns);
  const plainTurns = allTurns.filter((t) => t.actualClass === "plain");
  const toolTurns = allTurns.filter((t) => t.actualClass === "tool");

  return {
    runs,
    passedRuns: runs.filter((r) => r.status === "PASS").length,
    failedRuns: runs.filter((r) => r.status === "FAILED").length,
    totalTurns: allTurns.length,
    all: summarizeSlice(allTurns),
    plain: summarizeSlice(plainTurns),
    tool: summarizeSlice(toolTurns),
    llmProviderCounts: mergeCounts(runs.map((r) => r.llmProviderCounts)),
    clientLatencySourceCounts: mergeCounts(
      runs.map((r) => r.clientLatencySourceCounts),
    ),
    errors: {
      total: runs.reduce((s, r) => s + r.errors.total, 0),
      recoverable: runs.reduce((s, r) => s + r.errors.recoverable, 0),
      fatal: runs.reduce((s, r) => s + r.errors.fatal, 0),
      failovers: runs.reduce((s, r) => s + r.errors.failovers, 0),
      retries: runs.reduce((s, r) => s + r.errors.retries, 0),
      byCode: mergeCounts(runs.map((r) => r.errors.byCode)),
    },
    classMismatches: runs.flatMap((r) => r.classMismatches),
    orderIdMismatches: runs.flatMap((r) => r.orderIdMismatches),
    nonOkTurns: runs.flatMap((r) => r.nonOkTurns),
  };
}

function fmtMs(value: number | null): string {
  return value === null ? "—" : `${value.toFixed(1)} ms`;
}

function fmtStat(stat: StageStats): string {
  if (stat.n === 0) {
    return "—";
  }
  return `${fmtMs(stat.median)} / ${fmtMs(stat.p90)} (n=${stat.n})`;
}

function renderSliceTable(
  title: string,
  all: SliceSummary,
  plain: SliceSummary,
  tool: SliceSummary,
): string {
  const lines = [
    `### ${title}`,
    "",
    "| Stage | All turns (med / p90) | Plain turns (med / p90) | Tool turns (med / p90) |",
    "| --- | --- | --- | --- |",
    `| \`total_ms\` (server end-to-end) | ${fmtStat(all.total_ms)} | ${fmtStat(plain.total_ms)} | ${fmtStat(tool.total_ms)} |`,
    `| \`total_client_ms\` (client end-to-end) | ${fmtStat(all.total_client_ms)} | ${fmtStat(plain.total_client_ms)} | ${fmtStat(tool.total_client_ms)} |`,
    `| \`ack_audio_ms\` (tool ack clip) | ${fmtStat(all.ack_audio_ms)} | ${fmtStat(plain.ack_audio_ms)} | ${fmtStat(tool.ack_audio_ms)} |`,
    `| \`vad_end_ms\` | ${fmtStat(all.vad_end_ms)} | ${fmtStat(plain.vad_end_ms)} | ${fmtStat(tool.vad_end_ms)} |`,
    `| \`stt_final_ms\` | ${fmtStat(all.stt_final_ms)} | ${fmtStat(plain.stt_final_ms)} | ${fmtStat(tool.stt_final_ms)} |`,
    `| \`llm_first_token_ms\` | ${fmtStat(all.llm_first_token_ms)} | ${fmtStat(plain.llm_first_token_ms)} | ${fmtStat(tool.llm_first_token_ms)} |`,
    `| \`first_sentence_ms\` | ${fmtStat(all.first_sentence_ms)} | ${fmtStat(plain.first_sentence_ms)} | ${fmtStat(tool.first_sentence_ms)} |`,
    `| \`tool_ms\` (tool exec + follow-up LLM TTFT) | ${fmtStat(all.tool_ms)} | ${fmtStat(plain.tool_ms)} | ${fmtStat(tool.tool_ms)} |`,
    `| \`tts_first_audio_ms\` | ${fmtStat(all.tts_first_audio_ms)} | ${fmtStat(plain.tts_first_audio_ms)} | ${fmtStat(tool.tts_first_audio_ms)} |`,
    `| \`groq_queue_time_ms\` (from \`llm_request_summary\`) | ${fmtStat(all.groq_queue_time_ms)} | ${fmtStat(plain.groq_queue_time_ms)} | ${fmtStat(tool.groq_queue_time_ms)} |`,
  ];
  return lines.join("\n");
}

function renderFlagsAndCounts(params: {
  readonly llmProviderCounts: Readonly<Record<string, number>>;
  readonly clientLatencySourceCounts: Readonly<Record<string, number>>;
  readonly errors: BenchErrorCounts;
  readonly nonOkTurns: readonly BenchTurnRecord[];
  readonly classMismatches: readonly BenchTurnRecord[];
  readonly orderIdMismatches: readonly BenchTurnRecord[];
}): string {
  const lines: string[] = [];
  const providers = Object.entries(params.llmProviderCounts)
    .map(([k, v]) => `\`${k}\`: ${v}`)
    .join(", ");
  const sources = Object.entries(params.clientLatencySourceCounts)
    .map(([k, v]) => `\`${k}\`: ${v}`)
    .join(", ");
  const errorCodes =
    Object.entries(params.errors.byCode)
      .map(([k, v]) => `\`${k}\`: ${v}`)
      .join(", ") || "none";

  lines.push(`- **LLM providers:** ${providers || "none"}`);
  lines.push(`- **Client latency sources:** ${sources || "none"}`);
  lines.push(
    `- **Errors & failovers:** total=${params.errors.total}, recoverable=${params.errors.recoverable}, fatal=${params.errors.fatal}, failovers=${params.errors.failovers}, retries=${params.errors.retries} (${errorCodes})`,
  );

  if (params.nonOkTurns.length > 0) {
    lines.push(
      `- **Non-ok turns (retained):** ${params.nonOkTurns.map((t) => `${t.runId} #${t.index} (turn_id=${t.turnId}, outcome=${t.outcome})`).join("; ")}`,
    );
  }
  if (params.classMismatches.length > 0) {
    lines.push(
      `- **Label vs actual class mismatches (retained):** ${params.classMismatches.map((t) => `${t.runId} #${t.index} expected=${t.expectedClass} actual=${t.actualClass}`).join("; ")}`,
    );
  }
  if (params.orderIdMismatches.length > 0) {
    lines.push(
      `- **Order ID mismatches (flagged, retained):** ${params.orderIdMismatches.map((t) => `${t.runId} #${t.index} expected=${t.expectedOrderId ?? "none"} actual=[${t.actualOrderIds.join(",")}]`).join("; ")}`,
    );
  }

  return lines.join("\n");
}

function renderPerTurnTable(turns: readonly BenchTurnRecord[]): string {
  const lines = [
    "| # | Turn ID | Class (exp/act) | Outcome | Server `total_ms` | Client `total_client_ms` | `ack_audio_ms` | `tool_ms` (tool exec + follow-up LLM TTFT) | Order ID (exp/act) | Provider | Flags |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const t of turns) {
    const flags: string[] = [];
    if (t.outcome !== "ok") {
      flags.push(`outcome=${t.outcome}`);
    }
    if (t.classMismatch) {
      flags.push("class_mismatch");
    }
    if (t.orderIdMismatch) {
      flags.push("order_id_mismatch");
    }
    const expId = t.expectedOrderId ?? "—";
    const actId =
      t.actualOrderIds.length > 0 ? t.actualOrderIds.join(",") : "—";
    lines.push(
      `| ${t.index} | ${t.turnId} | ${t.expectedClass ?? "?"}/${t.actualClass} | ${t.outcome} | ${fmtMs(t.totalMs)} | ${fmtMs(t.totalClientMs)} | ${fmtMs(t.ackAudioMs)} | ${fmtMs(t.toolMs)} | ${expId}/${actId} | \`${t.llmProvider ?? "null"}\` | ${flags.join(", ") || "ok"} |`,
    );
  }
  return lines.join("\n");
}

/**
 * Formats a single 20-turn bench run summary as Markdown.
 */
export function renderBenchRunMarkdown(summary: BenchRunSummary): string {
  const serverSpecOk =
    summary.all.total_ms.median !== null &&
    summary.all.total_ms.median <= HEADLINE_TARGET_MS;
  const clientSpecOk =
    summary.all.total_client_ms.median !== null &&
    summary.all.total_client_ms.median <= HEADLINE_TARGET_MS;

  const lines = [
    `# Latency Bench Run: ${summary.runId}`,
    "",
    `- **Status:** ${summary.status}${summary.failureReasons.length > 0 ? ` (${summary.failureReasons.join("; ")})` : ""}`,
    `- **Session ID:** \`${summary.sessionId}\``,
    `- **Timestamp:** ${summary.timestampIso}`,
    `- **Turns:** ${summary.turnCount} total, ${summary.okCount} ok, ${summary.bargeInCount} barge-in(s)`,
    `- **Headline spec (\`median <= 1500 ms\`):** server=${fmtMs(summary.all.total_ms.median)} (${serverSpecOk ? "PASS" : "FAIL"}), client=${fmtMs(summary.all.total_client_ms.median)} (${clientSpecOk ? "PASS" : "FAIL"})`,
    "",
    renderFlagsAndCounts(summary),
    "",
    renderSliceTable(
      `Stage Summary (n=${summary.turnCount})`,
      summary.all,
      summary.plain,
      summary.tool,
    ),
    "",
    "### Per-Turn Breakdown",
    "",
    renderPerTurnTable(summary.turns),
    "",
  ];
  return lines.join("\n");
}

/**
 * Formats the pooled multi-run latency report section as Markdown.
 */
export function renderPooledBenchMarkdown(pooled: PooledBenchSummary): string {
  const serverSpecOk =
    pooled.all.total_ms.median !== null &&
    pooled.all.total_ms.median <= HEADLINE_TARGET_MS;
  const clientSpecOk =
    pooled.all.total_client_ms.median !== null &&
    pooled.all.total_client_ms.median <= HEADLINE_TARGET_MS;

  const lines: string[] = [
    `## Pooled Results (n=${pooled.totalTurns} turns across ${pooled.runs.length} runs)`,
    "",
    `- **Run status:** ${pooled.passedRuns} PASS, ${pooled.failedRuns} FAILED`,
    `- **Headline spec (\`median <= 1500 ms\`):** server=${fmtMs(pooled.all.total_ms.median)} (${serverSpecOk ? "PASS" : "FAIL"}), client=${fmtMs(pooled.all.total_client_ms.median)} (${clientSpecOk ? "PASS" : "FAIL"})`,
    "",
    renderFlagsAndCounts(pooled),
    "",
    renderSliceTable(
      `Pooled Stage Summary (n=${pooled.totalTurns})`,
      pooled.all,
      pooled.plain,
      pooled.tool,
    ),
    "",
    "### Per-Run Summary",
    "",
    "| Run | Status | Turns | Server `total_ms` (med / p90) | Client `total_client_ms` (med / p90) | Plain `total_ms` med | Tool `total_ms` med | Tool `ack_audio_ms` med | Failovers | Errors |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];

  for (const run of pooled.runs) {
    const statusNote =
      run.failureReasons.length > 0
        ? `FAILED (${run.failureReasons.join("; ")})`
        : "PASS";
    lines.push(
      `| \`${run.runId}\` | ${statusNote} | ${run.turnCount} | ${fmtStat(run.all.total_ms)} | ${fmtStat(run.all.total_client_ms)} | ${fmtMs(run.plain.total_ms.median)} | ${fmtMs(run.tool.total_ms.median)} | ${fmtMs(run.tool.ack_audio_ms.median)} | ${run.errors.failovers} | ${run.errors.total} |`,
    );
  }

  for (const run of pooled.runs) {
    lines.push("", renderBenchRunMarkdown(run));
  }

  return lines.join("\n");
}
