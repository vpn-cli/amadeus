import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { percentile } from "./stats.js";

export const GROQ_TPD_LIMIT = 200_000;
export const DEFAULT_TOKENS_PER_REQUEST = 600;
export const LEDGER_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface UsageLedgerEntry {
  readonly ts: string;
  readonly keyAlias?: string;
  readonly model: string;
  readonly prompt_tokens: number;
  readonly completion_tokens: number;
  readonly total_tokens: number;
  readonly estimated?: boolean;
}

export interface PlannedModelRequests {
  readonly keyAlias?: string;
  readonly model: string;
  readonly plannedRequests: number;
}

export interface ModelTokenBudget {
  readonly keyAlias?: string;
  readonly model: string;
  readonly plannedRequests: number;
  readonly ledgerSamples: number;
  readonly medianTokensPerRequest: number;
  readonly estimatedTokensSource: "ledger_median" | "default_600";
  readonly estimatedTokens: number;
  readonly usedLast24h: number;
  readonly usedRequestsLast24h?: number;
  readonly assumedUsed?: number;
  readonly projectedTotalTokens: number;
  readonly limitTpd: number;
  readonly withinLimit: boolean;
}

export interface LedgerCoverageInfo {
  readonly entryCount: number;
  readonly oldestTs: string | null;
  readonly ageMs: number | null;
  readonly isYoungerThan24h: boolean;
}

export function inferDefaultKeyAlias(model: string): string {
  return /^(?:models\/)?gemini/i.test(model) ? "gemini:1" : "groq:1";
}

export function resolveEntryKeyAlias(
  entry: Pick<UsageLedgerEntry, "model" | "keyAlias">,
): string {
  if (entry.keyAlias !== undefined && entry.keyAlias.trim().length > 0) {
    return entry.keyAlias.trim();
  }
  return inferDefaultKeyAlias(entry.model);
}

function isValidLedgerRecord(value: unknown): value is UsageLedgerEntry {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.ts === "string" &&
    r.ts.trim().length > 0 &&
    (r.keyAlias === undefined || (typeof r.keyAlias === "string" && r.keyAlias.trim().length > 0)) &&
    typeof r.model === "string" &&
    r.model.trim().length > 0 &&
    typeof r.prompt_tokens === "number" &&
    Number.isFinite(r.prompt_tokens) &&
    r.prompt_tokens >= 0 &&
    typeof r.completion_tokens === "number" &&
    Number.isFinite(r.completion_tokens) &&
    r.completion_tokens >= 0 &&
    typeof r.total_tokens === "number" &&
    Number.isFinite(r.total_tokens) &&
    r.total_tokens >= 0 &&
    (r.estimated === undefined || typeof r.estimated === "boolean")
  );
}

/**
 * Parses a JSONL usage ledger string, skipping blank or malformed lines.
 */
export function parseUsageLedger(raw: string): UsageLedgerEntry[] {
  const entries: UsageLedgerEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isValidLedgerRecord(parsed)) {
        entries.push({
          ts: parsed.ts,
          ...(parsed.keyAlias !== undefined ? { keyAlias: parsed.keyAlias.trim() } : {}),
          model: parsed.model,
          prompt_tokens: parsed.prompt_tokens,
          completion_tokens: parsed.completion_tokens,
          total_tokens: parsed.total_tokens,
          ...(parsed.estimated !== undefined ? { estimated: parsed.estimated } : {}),
        });
      }
    } catch {
      // Ignore malformed trailing/corrupt lines so a partial write never blocks reads.
    }
  }
  return entries;
}

export function readUsageLedger(filePath: string): UsageLedgerEntry[] {
  if (!existsSync(filePath)) {
    return [];
  }
  return parseUsageLedger(readFileSync(filePath, "utf8"));
}

export function appendUsageLedgerEntry(filePath: string, entry: UsageLedgerEntry): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  appendFileSync(filePath, `${JSON.stringify(entry)}\n`, "utf8");
}

/**
 * Computes the median total_tokens per request for a model from the ledger,
 * preferring measured (non-estimated) entries and falling back to DEFAULT_TOKENS_PER_REQUEST.
 */
export function estimateMedianTokensForModel(
  entries: readonly UsageLedgerEntry[],
  model: string,
): { readonly tokens: number; readonly source: "ledger_median" | "default_600"; readonly samples: number } {
  const modelEntries = entries.filter((e) => e.model === model);
  const measuredEntries = modelEntries.filter((e) => e.estimated !== true);
  const sourceEntries = measuredEntries.length > 0 ? measuredEntries : modelEntries;
  const median = percentile(
    sourceEntries.map((e) => e.total_tokens),
    0.5,
  );
  if (median !== null) {
    return {
      tokens: Math.ceil(median),
      source: "ledger_median",
      samples: sourceEntries.length,
    };
  }
  return {
    tokens: DEFAULT_TOKENS_PER_REQUEST,
    source: "default_600",
    samples: 0,
  };
}

/**
 * Reports whether the ledger covers a full 24h window based on its oldest entry timestamp.
 */
export function getLedgerCoverageInfo(
  entries: readonly UsageLedgerEntry[],
  nowMs: number = Date.now(),
): LedgerCoverageInfo {
  let oldestMs: number | null = null;
  let oldestTs: string | null = null;
  for (const entry of entries) {
    const tsMs = Date.parse(entry.ts);
    if (!Number.isFinite(tsMs)) continue;
    if (oldestMs === null || tsMs < oldestMs) {
      oldestMs = tsMs;
      oldestTs = entry.ts;
    }
  }
  if (oldestMs === null) {
    return {
      entryCount: entries.length,
      oldestTs: null,
      ageMs: null,
      isYoungerThan24h: true,
    };
  }
  const ageMs = Math.max(0, nowMs - oldestMs);
  return {
    entryCount: entries.length,
    oldestTs,
    ageMs,
    isYoungerThan24h: ageMs < LEDGER_WINDOW_MS,
  };
}

/**
 * Parses repeatable `--assume-used <model>=<tokens>` CLI flags.
 */
export function parseAssumeUsedArgs(argv: readonly string[]): ReadonlyMap<string, number> {
  const assumed = new Map<string, number>();
  const addSpec = (spec: string): void => {
    const eqIdx = spec.indexOf("=");
    if (eqIdx <= 0) {
      throw new Error(`Invalid --assume-used '${spec}': expected <model>=<tokens>`);
    }
    const model = spec.slice(0, eqIdx).trim();
    const rawTokens = spec.slice(eqIdx + 1).trim();
    if (model.length === 0) {
      throw new Error(`Invalid --assume-used '${spec}': model cannot be empty`);
    }
    if (!/^\d+$/.test(rawTokens)) {
      throw new Error(`Invalid --assume-used '${spec}': tokens must be a non-negative integer`);
    }
    const tokens = Number(rawTokens);
    if (!Number.isSafeInteger(tokens) || tokens < 0) {
      throw new Error(`Invalid --assume-used '${spec}': tokens must be a valid non-negative integer`);
    }
    assumed.set(model, (assumed.get(model) ?? 0) + tokens);
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--assume-used=")) {
      addSpec(arg.slice("--assume-used=".length));
    } else if (arg === "--assume-used") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error("--assume-used requires <model>=<tokens>");
      }
      addSpec(next);
      i += 1;
    }
  }
  return assumed;
}

/**
 * Computes 24h token and request counts for a `(keyAlias, model)` pair.
 * Entries without `keyAlias` are treated as `"groq:1"` or `"gemini:1"`.
 */
export function computeUsageLast24hForAliasModel(
  entries: readonly UsageLedgerEntry[],
  keyAlias: string,
  model: string,
  nowMs: number = Date.now(),
): { readonly usedTokens24h: number; readonly usedRequests24h: number } {
  const windowStartMs = nowMs - LEDGER_WINDOW_MS;
  let usedTokens24h = 0;
  let usedRequests24h = 0;
  for (const entry of entries) {
    if (entry.model !== model) continue;
    if (resolveEntryKeyAlias(entry) !== keyAlias) continue;
    const tsMs = Date.parse(entry.ts);
    if (Number.isFinite(tsMs) && tsMs >= windowStartMs && tsMs <= nowMs + 60_000) {
      usedTokens24h += entry.total_tokens;
      usedRequests24h += 1;
    }
  }
  return { usedTokens24h, usedRequests24h };
}

/**
 * Computes 24h token usage, median-based estimate, and TPD headroom for one `(keyAlias, model)` pair.
 */
export function computeModelTokenBudget(
  entries: readonly UsageLedgerEntry[],
  model: string,
  plannedRequests: number,
  nowMs: number = Date.now(),
  limitTpd: number = GROQ_TPD_LIMIT,
  assumedUsedByModel?: ReadonlyMap<string, number>,
  keyAlias?: string,
): ModelTokenBudget {
  const targetAlias = keyAlias ?? inferDefaultKeyAlias(model);
  const estimate = estimateMedianTokensForModel(entries, model);
  const medianTokensPerRequest = estimate.tokens;
  const estimatedTokensSource = estimate.source;
  const ledgerSamples = estimate.samples;
  const estimatedTokens = Math.ceil(plannedRequests * medianTokensPerRequest);

  const { usedTokens24h: ledgerUsedLast24h, usedRequests24h } =
    computeUsageLast24hForAliasModel(entries, targetAlias, model, nowMs);

  const assumedUsed =
    assumedUsedByModel?.get(`${targetAlias}|${model}`) ??
    assumedUsedByModel?.get(model) ??
    0;
  const usedLast24h = ledgerUsedLast24h + assumedUsed;
  const projectedTotalTokens = usedLast24h + estimatedTokens;
  return {
    ...(keyAlias !== undefined ? { keyAlias, usedRequestsLast24h: usedRequests24h } : {}),
    model,
    plannedRequests,
    ledgerSamples,
    medianTokensPerRequest,
    estimatedTokensSource,
    estimatedTokens,
    usedLast24h,
    ...(assumedUsed > 0 ? { assumedUsed } : {}),
    projectedTotalTokens,
    limitTpd,
    withinLimit: projectedTotalTokens <= limitTpd,
  };
}

/**
 * Aggregates planned request counts per distinct `(keyAlias, model)` pair and checks each against the TPD limit.
 */
export function evaluateGroqTokenBudgets(
  entries: readonly UsageLedgerEntry[],
  plans: readonly PlannedModelRequests[],
  nowMs: number = Date.now(),
  limitTpd: number = GROQ_TPD_LIMIT,
  assumedUsedByModel?: ReadonlyMap<string, number>,
): { readonly models: readonly ModelTokenBudget[]; readonly ok: boolean } {
  const aggregated = new Map<
    string,
    { readonly keyAlias: string | undefined; readonly model: string; plannedRequests: number }
  >();
  for (const plan of plans) {
    const resolvedAlias = plan.keyAlias ?? inferDefaultKeyAlias(plan.model);
    const pairKey = `${resolvedAlias}\0${plan.model}`;
    const existing = aggregated.get(pairKey);
    if (existing) {
      existing.plannedRequests += plan.plannedRequests;
    } else {
      aggregated.set(pairKey, {
        keyAlias: plan.keyAlias,
        model: plan.model,
        plannedRequests: plan.plannedRequests,
      });
    }
  }

  const models: ModelTokenBudget[] = [];
  for (const item of aggregated.values()) {
    models.push(
      computeModelTokenBudget(
        entries,
        item.model,
        item.plannedRequests,
        nowMs,
        limitTpd,
        assumedUsedByModel,
        item.keyAlias,
      ),
    );
  }

  return {
    models,
    ok: models.every((m) => m.withinLimit),
  };
}

export interface GeminiBudgetEvaluation {
  readonly keyAlias: string;
  readonly model: string;
  readonly plannedRequests: number;
  readonly usedRequests24h: number;
  readonly usedTokens24h: number;
  readonly rpdLimit: number;
  readonly remainingRpd: number;
  readonly rpmLimit: number;
  readonly tpmLimit: number;
  readonly ledgerSamples: number;
  readonly medianTokensPerRequest: number;
  readonly estimatedTokensSource: "ledger_median" | "default_600";
  readonly estimatedTokensPerMinute: number;
  readonly withinTpmLimit: boolean;
  readonly pacingMs: number;
  readonly withinRpdLimit: boolean;
}

/**
 * Computes inter-turn sleep duration after a turn that sent `requestsSent` (`k`) requests
 * and lasted `turnDurationMs`: `max(0, k * perRequestIntervalMs - turnDurationMs)`.
 */
export function computeTurnSleepMs(
  requestsSent: number,
  perRequestIntervalMs: number,
  turnDurationMs: number,
): number {
  if (requestsSent <= 0 || perRequestIntervalMs <= 0) {
    return 0;
  }
  const elapsed = Math.max(0, turnDurationMs);
  return Math.max(0, requestsSent * perRequestIntervalMs - elapsed);
}

/**
 * Checks Gemini daily request (RPD) headroom and estimated TPM for `(keyAlias, model)`.
 */
export function evaluateGeminiBudget(
  entries: readonly UsageLedgerEntry[],
  params: {
    readonly keyAlias: string;
    readonly model: string;
    readonly plannedRequests: number;
    readonly rpdLimit: number;
    readonly rpmLimit: number;
    readonly tpmLimit: number;
    readonly nowMs?: number;
  },
): GeminiBudgetEvaluation {
  const nowMs = params.nowMs ?? Date.now();
  const { usedTokens24h, usedRequests24h } = computeUsageLast24hForAliasModel(
    entries,
    params.keyAlias,
    params.model,
    nowMs,
  );
  const estimate = estimateMedianTokensForModel(entries, params.model);
  const remainingRpd = params.rpdLimit - usedRequests24h;
  const estimatedTokensPerMinute = params.rpmLimit * estimate.tokens;
  const withinTpmLimit = estimatedTokensPerMinute <= params.tpmLimit;
  // Pace slightly slower than exact limit boundary to stay strictly below RPM and TPM.
  const rpmPacingMs = Math.ceil(60_000 / params.rpmLimit) + 100;
  const tpmPacingMs = Math.ceil((estimate.tokens * 60_000) / params.tpmLimit) + 100;
  const pacingMs = Math.max(rpmPacingMs, tpmPacingMs);

  return {
    keyAlias: params.keyAlias,
    model: params.model,
    plannedRequests: params.plannedRequests,
    usedRequests24h,
    usedTokens24h,
    rpdLimit: params.rpdLimit,
    remainingRpd,
    rpmLimit: params.rpmLimit,
    tpmLimit: params.tpmLimit,
    ledgerSamples: estimate.samples,
    medianTokensPerRequest: estimate.tokens,
    estimatedTokensSource: estimate.source,
    estimatedTokensPerMinute,
    withinTpmLimit,
    pacingMs,
    withinRpdLimit: params.plannedRequests <= remainingRpd,
  };
}
