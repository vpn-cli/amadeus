/**
 * T13: requests-per-day (RPD) check from the Groq rate-limit headers.
 *
 * The usage ledger assumes a fixed 24 h window and does not see the app's requests or the requests
 * of other keys in the same Groq organization. The Groq headers do. One small chat request returns
 * `x-ratelimit-limit-requests`, `x-ratelimit-remaining-requests` and `x-ratelimit-reset-requests`.
 */
import { RPD_RETRY_MARGIN_PERCENT, type UsageLedgerEntry } from "./usage-ledger.js";

export type RpdSource = "ledger" | "headers";

/** Parses `--rpd-source=<ledger|headers>` (default `ledger`). */
export function parseRpdSourceFlag(raw: string | null): RpdSource {
  if (raw === null) {
    return "ledger";
  }
  const value = raw.trim();
  if (value === "ledger" || value === "headers") {
    return value;
  }
  throw new Error(`Invalid --rpd-source value '${raw}': expected ledger or headers`);
}

/**
 * Parses a Groq reset duration such as `14m24s`, `2h0m0.5s`, `7.66s` or `500ms` into seconds.
 * Returns null when the text is not a duration.
 */
export function parseGroqDurationSeconds(raw: string): number | null {
  const text = raw.trim();
  if (text === "") {
    return null;
  }
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/gy;
  let total = 0;
  let consumed = 0;
  for (const match of text.matchAll(re)) {
    const value = Number(match[1]);
    const unit = match[2];
    total += unit === "h" ? value * 3600 : unit === "m" ? value * 60 : unit === "ms" ? value / 1000 : value;
    consumed += match[0].length;
  }
  return consumed === text.length ? total : null;
}

export interface GroqRpdHeaders {
  readonly limit: number;
  readonly remaining: number;
  /** The raw `x-ratelimit-reset-requests` value (for example `14m24s`). */
  readonly resetRaw: string;
  readonly resetSeconds: number | null;
}

/** Reads the 3 request rate-limit headers (lower-case keys). Throws if limit or remaining is missing. */
export function parseGroqRpdHeaders(headers: Readonly<Record<string, string>>): GroqRpdHeaders {
  const read = (name: string): number => {
    const raw = headers[name];
    const value = raw === undefined ? Number.NaN : Number(raw.trim());
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`Groq response has no valid ${name} header (got ${JSON.stringify(raw ?? null)})`);
    }
    return value;
  };
  const resetRaw = headers["x-ratelimit-reset-requests"] ?? "";
  return {
    limit: read("x-ratelimit-limit-requests"),
    remaining: read("x-ratelimit-remaining-requests"),
    resetRaw,
    resetSeconds: parseGroqDurationSeconds(resetRaw),
  };
}

export interface GroqTokenHeaders {
  readonly limit: number;
  readonly remaining: number;
  /** The raw `x-ratelimit-reset-tokens` value (for example `7.66s`). */
  readonly resetRaw: string;
  readonly resetSeconds: number | null;
}

/**
 * Reads the 3 token rate-limit headers (lower-case keys). On Groq these headers give the tokens per
 * minute (TPM). Returns null if the limit or the remaining value is absent or not a valid number.
 */
export function parseGroqTokenHeaders(headers: Readonly<Record<string, string>>): GroqTokenHeaders | null {
  const read = (name: string): number | null => {
    const raw = headers[name];
    const value = raw === undefined ? Number.NaN : Number(raw.trim());
    return Number.isInteger(value) && value >= 0 ? value : null;
  };
  const limit = read("x-ratelimit-limit-tokens");
  const remaining = read("x-ratelimit-remaining-tokens");
  if (limit === null || remaining === null) {
    return null;
  }
  const resetRaw = headers["x-ratelimit-reset-tokens"] ?? "";
  return { limit, remaining, resetRaw, resetSeconds: parseGroqDurationSeconds(resetRaw) };
}

export interface HeaderRpdEvaluation {
  readonly plannedRequests: number;
  readonly plannedWithRetries: number;
  /** plannedWithRetries + 1 (T13 rule). */
  readonly required: number;
  readonly remaining: number;
  readonly ok: boolean;
}

/** T13 stop rule: STOP if planned + 10% + 1 > header remaining. */
export function evaluateHeaderRpd(plannedRequests: number, remaining: number): HeaderRpdEvaluation {
  const plannedWithRetries = Math.ceil((plannedRequests * (100 + RPD_RETRY_MARGIN_PERCENT)) / 100);
  const required = plannedWithRetries + 1;
  return { plannedRequests, plannedWithRetries, required, remaining, ok: required <= remaining };
}

export interface HeaderProbeOptions {
  readonly fetchImpl: typeof fetch;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly keyAlias: string;
  readonly recordLedger: (entry: UsageLedgerEntry) => void;
  readonly now?: () => Date;
  readonly timeoutMs?: number;
  /** The `reasoning_effort` of the request (default `none`). With null, the request has no such field. */
  readonly reasoningEffort?: string | null;
}

export interface HeaderProbeResult {
  readonly status: number;
  readonly headers: GroqRpdHeaders;
}

export interface RawHeaderProbeResult {
  readonly status: number;
  /** All response headers, with lower-case keys. */
  readonly rawHeaders: Readonly<Record<string, string>>;
  readonly bodyText: string;
}

/**
 * Sends 1 small non-streaming chat request with the selected key and model, and writes it to the
 * ledger (tokens from `usage`, or `http_status` on an HTTP error). Returns the raw response headers.
 */
export async function sendGroqHeaderProbe(opts: HeaderProbeOptions): Promise<RawHeaderProbeResult> {
  const reasoningEffort = opts.reasoningEffort === undefined ? "none" : opts.reasoningEffort;
  const res = await opts.fetchImpl(`${opts.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${opts.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: opts.model,
      messages: [{ role: "user", content: "Reply with OK." }],
      max_completion_tokens: 8,
      ...(reasoningEffort === null ? {} : { reasoning_effort: reasoningEffort }),
      stream: false,
    }),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
  });
  const headers: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  const bodyText = await res.text();
  const ts = (opts.now?.() ?? new Date()).toISOString();
  if (res.ok) {
    let usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } = {};
    try {
      usage = (JSON.parse(bodyText) as { usage?: typeof usage }).usage ?? {};
    } catch {
      usage = {};
    }
    const prompt = usage.prompt_tokens ?? 0;
    const completion = usage.completion_tokens ?? 0;
    opts.recordLedger({
      ts,
      keyAlias: opts.keyAlias,
      model: opts.model,
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: usage.total_tokens ?? prompt + completion,
    });
  } else {
    opts.recordLedger({
      ts,
      keyAlias: opts.keyAlias,
      model: opts.model,
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      http_status: res.status,
    });
  }
  return { status: res.status, rawHeaders: headers, bodyText };
}

/**
 * Sends 1 small chat request (see `sendGroqHeaderProbe`) and returns the RPD headers. Throws with
 * the start of the body if the headers are absent.
 */
export async function probeGroqRpdHeaders(opts: HeaderProbeOptions): Promise<HeaderProbeResult> {
  const raw = await sendGroqHeaderProbe(opts);
  try {
    return { status: raw.status, headers: parseGroqRpdHeaders(raw.rawHeaders) };
  } catch (err) {
    throw new Error(
      `RPD header check failed (HTTP ${raw.status}): ${(err as Error).message}; body: ${raw.bodyText.slice(0, 500)}`,
    );
  }
}

export type HeaderRpdCheckResult =
  | { readonly kind: "skipped_dry_run" }
  | {
      readonly kind: "checked";
      readonly probe: HeaderProbeResult;
      readonly evaluation: HeaderRpdEvaluation;
    };

/** Runs the header check, or skips it (no request) in a dry run. */
export async function runHeaderRpdCheck(
  params: HeaderProbeOptions & { readonly dryRun: boolean; readonly plannedRequests: number },
): Promise<HeaderRpdCheckResult> {
  if (params.dryRun) {
    return { kind: "skipped_dry_run" };
  }
  const probe = await probeGroqRpdHeaders(params);
  return { kind: "checked", probe, evaluation: evaluateHeaderRpd(params.plannedRequests, probe.headers.remaining) };
}

/** One line with the ledger values and the header values side by side. */
export function formatHeaderRpdLine(
  ledger: { readonly usedRequests24h: number; readonly rpdLimit: number; readonly remainingRequests: number },
  result: HeaderRpdCheckResult,
  plannedRequests: number,
): string {
  const ledgerPart = `ledger: used=${ledger.usedRequests24h}/${ledger.rpdLimit} remaining=${ledger.remainingRequests}`;
  if (result.kind === "skipped_dry_run") {
    const ev = evaluateHeaderRpd(plannedRequests, 0);
    return `  RPD source=headers | ${ledgerPart} | headers: header check skipped (dry run) | planned=${ev.plannedWithRetries} + 1 = ${ev.required}`;
  }
  const h = result.probe.headers;
  const ev = result.evaluation;
  const reset = h.resetSeconds === null ? h.resetRaw : `${h.resetRaw} (${h.resetSeconds} s)`;
  return (
    `  RPD source=headers | ${ledgerPart} | headers: limit=${h.limit} remaining=${h.remaining} reset=${reset} | ` +
    `planned=${ev.plannedWithRetries} (${ev.plannedRequests} + 10% retries) + 1 = ${ev.required} -> ${ev.ok ? "OK" : "STOP"}`
  );
}
