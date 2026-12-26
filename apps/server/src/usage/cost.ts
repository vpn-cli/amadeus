import type { PriceEntry, PriceTable } from "./price-table.js";
import {
  compareUsageKeys,
  ZERO_USAGE_COUNTERS,
  type TurnUsageRow,
  type UsageCounters,
  type UsageSource,
  type UsageStage,
} from "./types.js";

/**
 * Pure cost calculation: no I/O, no clock, no random value, no rounding.
 */

export type UnknownCostReason = "no_price_entry" | "price_not_confirmed";

export interface CostLine extends UsageCounters {
  readonly stage: UsageStage;
  readonly adapter: string;
  readonly model: string;
  /**
   * The source of the quantity: "adapter" or "pipeline" for stages "stt" and
   * "tts", and null for stage "llm".
   */
  readonly source: UsageSource | null;
  readonly price: PriceEntry | null;
  readonly costUsd: number | null;
  readonly unknownReason: UnknownCostReason | null;
}

export interface CallCost {
  readonly lines: readonly CostLine[];
  readonly totalUsd: number | null;
  readonly callDurationMs: number | null;
  readonly usdPerMinute: number | null;
}

export interface PriceKey {
  readonly stage: UsageStage;
  readonly adapter: string;
  readonly model: string;
}

/**
 * The first entry with the same stage and adapter. For stage "llm", the model
 * must also be the same. For "stt" and "tts", key.model is ignored.
 */
export function findPriceEntry(table: PriceTable, key: PriceKey): PriceEntry | null {
  for (const entry of table.entries) {
    if (entry.stage !== key.stage || entry.adapter !== key.adapter) continue;
    if (entry.stage === "llm" && entry.model !== key.model) continue;
    return entry;
  }
  return null;
}

type MutableCounters = { -readonly [K in keyof UsageCounters]: UsageCounters[K] };

interface Group extends PriceKey {
  readonly source: UsageSource | null;
  readonly counters: MutableCounters;
}

/**
 * The source of the quantity of a row. A row with no mark has the source
 * "pipeline". An llm row has no source.
 */
function sourceOf(row: TurnUsageRow): UsageSource | null {
  switch (row.stage) {
    case "stt":
      return row.sttSource ?? "pipeline";
    case "tts":
      return row.ttsSource ?? "pipeline";
    case "llm":
      return null;
  }
}

/** Sequence of the sources in the report: "adapter" before "pipeline". */
function sourceRank(source: UsageSource | null): number {
  if (source === "adapter") return 0;
  if (source === "pipeline") return 1;
  return 2;
}

function addCounters(target: MutableCounters, row: UsageCounters): void {
  target.sttAudioMs += row.sttAudioMs;
  target.llmPromptTokens += row.llmPromptTokens;
  target.llmCompletionTokens += row.llmCompletionTokens;
  target.llmRequests += row.llmRequests;
  target.llmRequestsWithoutUsage += row.llmRequestsWithoutUsage;
  target.ttsChars += row.ttsChars;
}

function costOf(
  entry: PriceEntry,
  counters: UsageCounters,
): { readonly costUsd: number | null; readonly unknownReason: UnknownCostReason | null } {
  switch (entry.unit) {
    case "usd_per_audio_minute":
    case "usd_per_audio_hour": {
      if (entry.stage !== "stt" || entry.price === null) {
        return { costUsd: null, unknownReason: "price_not_confirmed" };
      }
      const msPerUnit = entry.unit === "usd_per_audio_minute" ? 60_000 : 3_600_000;
      return { costUsd: (counters.sttAudioMs / msPerUnit) * entry.price, unknownReason: null };
    }
    case "usd_per_million_tokens": {
      if (entry.stage !== "llm" || entry.inputPrice === null || entry.outputPrice === null) {
        return { costUsd: null, unknownReason: "price_not_confirmed" };
      }
      return {
        costUsd:
          (counters.llmPromptTokens / 1e6) * entry.inputPrice +
          (counters.llmCompletionTokens / 1e6) * entry.outputPrice,
        unknownReason: null,
      };
    }
    case "usd_per_thousand_characters": {
      if (entry.stage !== "tts" || entry.price === null) {
        return { costUsd: null, unknownReason: "price_not_confirmed" };
      }
      return { costUsd: (counters.ttsChars / 1000) * entry.price, unknownReason: null };
    }
  }
}

/**
 * Groups the usage rows by (stage, adapter, model, source), adds the counters, and
 * gives the cost of each group, the total and the cost for each minute.
 * A missing entry or a null price gives a null cost ("unknown").
 */
export function computeCallCost(
  rows: readonly TurnUsageRow[],
  table: PriceTable,
  callDurationMs: number | null,
): CallCost {
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const source = sourceOf(row);
    const id = JSON.stringify([row.stage, row.adapter, row.model, source]);
    let group = groups.get(id);
    if (group === undefined) {
      group = {
        stage: row.stage,
        adapter: row.adapter,
        model: row.model,
        source,
        counters: { ...ZERO_USAGE_COUNTERS },
      };
      groups.set(id, group);
    }
    addCounters(group.counters, row);
  }

  const sorted = [...groups.values()].sort(
    (a, b) =>
      compareUsageKeys({ ...a, turnId: 0 }, { ...b, turnId: 0 }) ||
      sourceRank(a.source) - sourceRank(b.source),
  );

  const lines: CostLine[] = sorted.map((group) => {
    const price = findPriceEntry(table, group);
    const { costUsd, unknownReason } =
      price === null
        ? { costUsd: null, unknownReason: "no_price_entry" as const }
        : costOf(price, group.counters);
    return {
      stage: group.stage,
      adapter: group.adapter,
      model: group.model,
      source: group.source,
      ...group.counters,
      price,
      costUsd,
      unknownReason,
    };
  });

  let totalUsd: number | null = 0;
  for (const line of lines) {
    if (line.costUsd === null) {
      totalUsd = null;
      break;
    }
    totalUsd += line.costUsd;
  }

  const usdPerMinute =
    totalUsd === null || callDurationMs === null || callDurationMs <= 0
      ? null
      : totalUsd / (callDurationMs / 60_000);

  return { lines, totalUsd, callDurationMs, usdPerMinute };
}
