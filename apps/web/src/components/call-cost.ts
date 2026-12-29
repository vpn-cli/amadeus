/**
 * The body of GET /sessions/:id/cost and its display text. Pure: no I/O and no React.
 * The types copy the server body (apps/server/src/usage/cost-route.ts). The web does not import from apps/server.
 * The web computes no price: it only checks the body and formats the values of the server.
 */

export type CostStage = "stt" | "llm" | "tts";
export type CostUnknownReason = "no_price_entry" | "price_not_confirmed";

/** One line of the body: the usage and the cost of one stage, adapter and model. */
export interface CallCostLine {
  readonly stage: CostStage;
  readonly adapter: string;
  readonly model: string;
  readonly cost_usd: number | null;
  readonly unknown_reason: CostUnknownReason | null;
  readonly stt_audio_ms: number;
  readonly llm_prompt_tokens: number;
  readonly llm_completion_tokens: number;
  readonly llm_requests: number;
  /** The LLM requests that ended with no usage report. If it is above 0, cost_usd can be too low. */
  readonly llm_requests_without_usage: number;
  readonly tts_chars: number;
}

/** The 200 body of GET /sessions/:id/cost. */
export interface CallCostBody {
  readonly session_id: string;
  readonly currency: string;
  readonly total_usd: number | null;
  readonly usd_per_minute: number | null;
  readonly call_duration_ms: number | null;
  readonly lines: readonly CallCostLine[];
}

type PlainObject = Readonly<Record<string, unknown>>;

const STAGES: readonly CostStage[] = ["stt", "llm", "tts"];
const UNKNOWN_REASONS: readonly CostUnknownReason[] = ["no_price_entry", "price_not_confirmed"];

function isPlainObject(value: unknown): value is PlainObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isCountOrNull(value: unknown): value is number | null {
  return value === null || isCount(value);
}

/** The length of a call. It is below 0 if the clock of the server went back during the call. */
function isDurationOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function isFilledString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isStage(value: unknown): value is CostStage {
  return STAGES.some((stage) => stage === value);
}

function isUnknownReasonOrNull(value: unknown): value is CostUnknownReason | null {
  return value === null || UNKNOWN_REASONS.some((reason) => reason === value);
}

function parseLine(raw: unknown): CallCostLine | null {
  if (!isPlainObject(raw)) {
    return null;
  }
  const {
    stage,
    adapter,
    model,
    cost_usd,
    unknown_reason,
    stt_audio_ms,
    llm_prompt_tokens,
    llm_completion_tokens,
    llm_requests,
    llm_requests_without_usage,
    tts_chars,
  } = raw;
  if (
    !isStage(stage) ||
    typeof adapter !== "string" ||
    typeof model !== "string" ||
    !isCountOrNull(cost_usd) ||
    !isUnknownReasonOrNull(unknown_reason) ||
    !isCount(stt_audio_ms) ||
    !isCount(llm_prompt_tokens) ||
    !isCount(llm_completion_tokens) ||
    !isCount(llm_requests) ||
    !isCount(llm_requests_without_usage) ||
    !isCount(tts_chars)
  ) {
    return null;
  }
  return {
    stage,
    adapter,
    model,
    cost_usd,
    unknown_reason,
    stt_audio_ms,
    llm_prompt_tokens,
    llm_completion_tokens,
    llm_requests,
    llm_requests_without_usage,
    tts_chars,
  };
}

/**
 * Checks a body of GET /sessions/:id/cost. It never throws.
 * It gives null for a body of a different form, and a new object with only the known keys for a good body.
 */
export function parseCallCostBody(raw: unknown): CallCostBody | null {
  if (!isPlainObject(raw)) {
    return null;
  }
  const { session_id, currency, total_usd, usd_per_minute, call_duration_ms, lines } = raw;
  if (
    !isFilledString(session_id) ||
    !isFilledString(currency) ||
    !isCountOrNull(total_usd) ||
    !isCountOrNull(usd_per_minute) ||
    !isDurationOrNull(call_duration_ms) ||
    !Array.isArray(lines)
  ) {
    return null;
  }
  const parsedLines: CallCostLine[] = [];
  for (const rawLine of lines as readonly unknown[]) {
    const parsed = parseLine(rawLine);
    if (parsed === null) {
      return null;
    }
    parsedLines.push(parsed);
  }
  return { session_id, currency, total_usd, usd_per_minute, call_duration_ms, lines: parsedLines };
}

/** Formats an amount in USD with 6 decimals. null gives "unknown". */
export function formatUsd(value: number | null): string {
  if (value === null) {
    return "unknown";
  }
  const fixed = value.toFixed(6);
  if (value > 0 && fixed === "0.000000") {
    return "less than 0.000001 USD";
  }
  return `${fixed} USD`;
}

/** The display text of one line of the body. */
export interface CallCostLineView {
  readonly stage: "STT" | "LLM" | "TTS";
  readonly name: string;
  readonly quantity: string;
  readonly cost: string;
  readonly known: boolean;
}

/** The display text of a body of GET /sessions/:id/cost. */
export interface CallCostView {
  readonly total: string;
  readonly totalKnown: boolean;
  readonly perMinute: string;
  readonly lines: readonly CallCostLineView[];
}

const STAGE_LABEL: Readonly<Record<CostStage, CallCostLineView["stage"]>> = {
  stt: "STT",
  llm: "LLM",
  tts: "TTS",
};

const LINE_UNKNOWN_TEXT: Readonly<Record<CostUnknownReason, string>> = {
  no_price_entry: "unknown: no price for this adapter",
  price_not_confirmed: "unknown: the price is not confirmed",
};

const TOTAL_UNKNOWN_TEXT: Readonly<Record<CostUnknownReason, string>> = {
  no_price_entry: "unknown: no price for an adapter of this call",
  price_not_confirmed: "unknown: a price of this call is not confirmed",
};

/** The text of the cost for each minute when the total is not known. */
const TOTAL_IS_UNKNOWN = "unknown: the total is unknown";

/** A count and its word: the singular word only when the count is exactly 1. */
function countOf(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function lineName(line: CallCostLine): string {
  if (line.stage === "llm" && line.model !== "") {
    return `${line.adapter} ${line.model}`;
  }
  return line.adapter;
}

function lineQuantity(line: CallCostLine): string {
  switch (line.stage) {
    case "stt":
      return `${(line.stt_audio_ms / 1000).toFixed(3)} s of audio`;
    case "llm":
      return [
        countOf(line.llm_prompt_tokens, "prompt token", "prompt tokens"),
        countOf(line.llm_completion_tokens, "completion token", "completion tokens"),
        countOf(line.llm_requests, "request", "requests"),
        ...(line.llm_requests_without_usage > 0 ? [`${line.llm_requests_without_usage} with no usage`] : []),
      ].join(", ");
    case "tts":
      return countOf(line.tts_chars, "character", "characters");
  }
}

function lineCost(line: CallCostLine): string {
  if (line.cost_usd !== null) {
    return formatUsd(line.cost_usd);
  }
  return line.unknown_reason === null ? "unknown" : LINE_UNKNOWN_TEXT[line.unknown_reason];
}

function totalText(body: CallCostBody): string {
  if (body.total_usd !== null) {
    return formatUsd(body.total_usd);
  }
  const reason = body.lines.find((line) => line.cost_usd === null)?.unknown_reason ?? null;
  return reason === null ? "unknown" : TOTAL_UNKNOWN_TEXT[reason];
}

function perMinuteText(body: CallCostBody): string {
  if (body.usd_per_minute !== null) {
    return formatUsd(body.usd_per_minute);
  }
  if (body.total_usd === null) {
    return TOTAL_IS_UNKNOWN;
  }
  if (body.call_duration_ms === null) {
    return "unknown: the call has no end time";
  }
  return "unknown";
}

/**
 * Adds the lines with the same stage, adapter and model. The server gives 2 such lines when the adapter
 * reported the usage of some turns and the pipeline counted the others. An unknown cost stays unknown.
 */
function mergeSameLines(lines: readonly CallCostLine[]): CallCostLine[] {
  const merged = new Map<string, CallCostLine>();
  for (const line of lines) {
    const key = JSON.stringify([line.stage, line.adapter, line.model]);
    const sum = merged.get(key);
    if (sum === undefined) {
      merged.set(key, line);
      continue;
    }
    merged.set(key, {
      ...sum,
      cost_usd: sum.cost_usd === null || line.cost_usd === null ? null : sum.cost_usd + line.cost_usd,
      unknown_reason: sum.unknown_reason ?? line.unknown_reason,
      stt_audio_ms: sum.stt_audio_ms + line.stt_audio_ms,
      llm_prompt_tokens: sum.llm_prompt_tokens + line.llm_prompt_tokens,
      llm_completion_tokens: sum.llm_completion_tokens + line.llm_completion_tokens,
      llm_requests: sum.llm_requests + line.llm_requests,
      llm_requests_without_usage: sum.llm_requests_without_usage + line.llm_requests_without_usage,
      tts_chars: sum.tts_chars + line.tts_chars,
    });
  }
  return [...merged.values()];
}

/**
 * Gives the display text of a cost body. The lines keep the order of the body.
 * A body with no line has no stored usage. The server gives a total of 0 for it, but the real cost is not known.
 */
export function describeCallCost(body: CallCostBody): CallCostView {
  if (body.lines.length === 0) {
    return { total: "unknown: no usage is stored", totalKnown: false, perMinute: TOTAL_IS_UNKNOWN, lines: [] };
  }
  return {
    total: totalText(body),
    totalKnown: body.total_usd !== null,
    perMinute: perMinuteText(body),
    lines: mergeSameLines(body.lines).map((line) => ({
      stage: STAGE_LABEL[line.stage],
      name: lineName(line),
      quantity: lineQuantity(line),
      cost: lineCost(line),
      known: line.cost_usd !== null,
    })),
  };
}
