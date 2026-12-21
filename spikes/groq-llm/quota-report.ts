/**
 * E1: a quota report for a list of Groq models.
 *
 * It sends 1 small chat request for each model and reads the rate-limit headers of the response:
 * the requests per day (RPD) and the tokens per minute (TPM). The limits are for the organization of
 * the selected key.
 */
import {
  parseGroqRpdHeaders,
  parseGroqTokenHeaders,
  sendGroqHeaderProbe,
  type GroqRpdHeaders,
  type GroqTokenHeaders,
  type HeaderProbeOptions,
} from "./rpd-headers.js";

/** Parses `--quota-models=<id,id,...>` into a list of model ids with no duplicates. */
export function parseQuotaModelsFlag(raw: string | null): readonly string[] {
  if (raw === null) {
    throw new Error("--quota-report needs --quota-models=<id,id,...>");
  }
  const models = [
    ...new Set(
      raw
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part !== ""),
    ),
  ];
  if (models.length === 0) {
    throw new Error(`Invalid --quota-models value '${raw}': expected one or more model ids`);
  }
  return models;
}

/**
 * The `reasoning_effort` of the probe request. Qwen accepts `none`, which gives the smallest reply.
 * For other models the field is absent (null), because not all models accept `none`.
 */
export function quotaProbeReasoningEffort(model: string): string | null {
  return model.startsWith("qwen/") ? "none" : null;
}

export interface QuotaReportRow {
  readonly model: string;
  /** The HTTP status, or null if the request got no response. */
  readonly status: number | null;
  readonly requests: GroqRpdHeaders | null;
  readonly tokens: GroqTokenHeaders | null;
  /** The reason for an absent value: a transport error, or the start of an HTTP error body. */
  readonly note: string | null;
}

export type QuotaReportOptions = Omit<HeaderProbeOptions, "model" | "reasoningEffort"> & {
  readonly models: readonly string[];
};

function oneLine(text: string, maxLength: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > maxLength ? `${flat.slice(0, maxLength)}...` : flat;
}

/** The `error.message` of a JSON error body, or the body text if it has no such field. */
function errorNote(bodyText: string): string {
  try {
    const message = (JSON.parse(bodyText) as { error?: { message?: unknown } } | null)?.error?.message;
    if (typeof message === "string" && message.trim() !== "") {
      return oneLine(message, 160);
    }
  } catch {
    // The body is not JSON. Use the text.
  }
  return oneLine(bodyText, 160);
}

/** Sends the requests in sequence, 1 for each model. An error for one model does not stop the run. */
export async function collectQuotaReport(opts: QuotaReportOptions): Promise<readonly QuotaReportRow[]> {
  const { models, ...probeOpts } = opts;
  const rows: QuotaReportRow[] = [];
  for (const model of models) {
    let raw;
    try {
      raw = await sendGroqHeaderProbe({ ...probeOpts, model, reasoningEffort: quotaProbeReasoningEffort(model) });
    } catch (err) {
      rows.push({ model, status: null, requests: null, tokens: null, note: oneLine((err as Error).message, 160) });
      continue;
    }
    let requests: GroqRpdHeaders | null = null;
    try {
      requests = parseGroqRpdHeaders(raw.rawHeaders);
    } catch {
      requests = null;
    }
    const ok = raw.status >= 200 && raw.status < 300;
    rows.push({
      model,
      status: raw.status,
      requests,
      tokens: parseGroqTokenHeaders(raw.rawHeaders),
      note: ok ? null : errorNote(raw.bodyText),
    });
  }
  return rows;
}

function cell(value: number | string | null | undefined): string {
  return value === null || value === undefined || value === "" ? "n/a" : `\`${value}\``;
}

/** A Markdown table with one line for each model. */
export function formatQuotaReport(rows: readonly QuotaReportRow[]): readonly string[] {
  return [
    "| Model | HTTP | RPD limit | RPD remaining | RPD reset | TPM limit | TPM remaining | TPM reset | Note |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows.map((row) =>
      [
        "",
        cell(row.model),
        cell(row.status),
        cell(row.requests?.limit),
        cell(row.requests?.remaining),
        cell(row.requests?.resetRaw),
        cell(row.tokens?.limit),
        cell(row.tokens?.remaining),
        cell(row.tokens?.resetRaw),
        row.note === null ? "" : row.note.replace(/\|/g, "\\|"),
        "",
      ]
        .join(" | ")
        .trim(),
    ),
  ];
}
