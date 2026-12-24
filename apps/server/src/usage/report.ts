import type { TurnRepository } from "../db/repo.js";
import { computeCallCost, type CallCost, type CostLine } from "./cost.js";
import type { PriceTable } from "./price-table.js";
import {
  ZERO_USAGE_COUNTERS,
  type TurnUsageRow,
  type UsageCounters,
} from "./types.js";

/**
 * The cost report of one call: the stored usage and the cost from the price table.
 */
export interface CallCostReport {
  readonly sessionId: string;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly usage: readonly TurnUsageRow[];
  /** The sum of each usage counter over all rows of `usage`. Each counter is 0 if there is no row. */
  readonly usageTotals: UsageCounters;
  readonly cost: CallCost;
}

/**
 * Adds each usage counter over all rows. Pure.
 */
export function sumUsageCounters(rows: readonly UsageCounters[]): UsageCounters {
  let totals: UsageCounters = { ...ZERO_USAGE_COUNTERS };
  for (const row of rows) {
    totals = {
      sttAudioMs: totals.sttAudioMs + row.sttAudioMs,
      llmPromptTokens: totals.llmPromptTokens + row.llmPromptTokens,
      llmCompletionTokens: totals.llmCompletionTokens + row.llmCompletionTokens,
      llmRequests: totals.llmRequests + row.llmRequests,
      llmRequestsWithoutUsage:
        totals.llmRequestsWithoutUsage + row.llmRequestsWithoutUsage,
      ttsChars: totals.ttsChars + row.ttsChars,
    };
  }
  return totals;
}

/**
 * Reads the session and its usage rows, and computes the cost of the call.
 * Gives null if the session is not in the database.
 */
export function buildCallCostReport(
  repo: Pick<TurnRepository, "getSession" | "getTurnUsage">,
  sessionId: string,
  table: PriceTable,
): CallCostReport | null {
  const saved = repo.getSession(sessionId);
  if (saved === null) {
    return null;
  }
  const startedAt = saved.session.started_at;
  const endedAt = saved.session.ended_at;
  const usage = repo.getTurnUsage(sessionId);
  const cost = computeCallCost(
    usage,
    table,
    endedAt === null ? null : endedAt - startedAt,
  );
  const usageTotals = sumUsageCounters(usage);
  return { sessionId, startedAt, endedAt, usage, usageTotals, cost };
}

function formatCost(line: CostLine): string {
  if (line.costUsd !== null) {
    return `${line.costUsd.toFixed(6)} USD`;
  }
  return line.unknownReason === "price_not_confirmed"
    ? "unknown (price not confirmed)"
    : "unknown (no price entry)";
}

function formatLine(line: CostLine): string {
  const cost = formatCost(line);
  switch (line.stage) {
    case "stt":
      return `STT ${line.adapter}: ${(line.sttAudioMs / 1000).toFixed(3)} s of audio (source: ${line.source ?? "pipeline"}), cost ${cost}`;
    case "llm":
      return (
        `LLM ${line.adapter} ${line.model}: ${line.llmPromptTokens} prompt tokens, ` +
        `${line.llmCompletionTokens} completion tokens, ${line.llmRequests} requests, ` +
        `${line.llmRequestsWithoutUsage} requests with no usage, cost ${cost}`
      );
    case "tts":
      return `TTS ${line.adapter}: ${line.ttsChars} characters (source: ${line.source ?? "pipeline"}), cost ${cost}`;
  }
}

/**
 * Gives the report as text lines for a person. No line break at the end.
 */
export function renderCallCostText(report: CallCostReport): string {
  const { cost } = report;
  const lines: string[] = [`Session: ${report.sessionId}`];
  lines.push(
    cost.callDurationMs === null
      ? "Call duration: unknown (the call has no end time)"
      : `Call duration: ${(cost.callDurationMs / 1000).toFixed(3)} s`,
  );
  if (report.usage.length === 0) {
    lines.push("No usage is stored for this call.");
  }
  for (const line of cost.lines) {
    lines.push(formatLine(line));
  }
  if (report.usage.length > 0) {
    const totals = report.usageTotals;
    lines.push(
      `Total usage: ${(totals.sttAudioMs / 1000).toFixed(3)} s of STT audio, ` +
        `${totals.llmPromptTokens} LLM prompt tokens, ` +
        `${totals.llmCompletionTokens} LLM completion tokens, ` +
        `${totals.ttsChars} TTS characters`,
    );
  }
  lines.push(
    cost.totalUsd === null
      ? "Total cost: unknown"
      : `Total cost: ${cost.totalUsd.toFixed(6)} USD`,
  );
  lines.push(
    cost.usdPerMinute === null
      ? "Cost for each minute: unknown"
      : `Cost for each minute: ${cost.usdPerMinute.toFixed(6)} USD`,
  );
  return lines.join("\n");
}
