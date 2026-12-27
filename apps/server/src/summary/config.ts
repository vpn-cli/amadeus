/**
 * Call summary config from the environment. The summary is off by default, because
 * each summary uses 1 request of the daily limit of its model. A wrong value throws,
 * so that a typing error does not change the behavior without a message.
 */

/**
 * The LLM provider of the summary request. "groq" uses GROQ_API_KEY. "local" uses the
 * local OpenAI-compatible server of LOCAL_LLM_BASE_URL and needs no key.
 */
export const SUMMARY_PROVIDERS = ["groq", "local"] as const;
export type SummaryProvider = (typeof SUMMARY_PROVIDERS)[number];

export interface SummaryConfig {
  /** true: one LLM request writes a summary after each call. */
  readonly enabled: boolean;
  /** The model of the summary request. */
  readonly model: string;
  /** The timeout of the summary request, in ms. */
  readonly timeoutMs: number;
  /** The LLM provider of the summary request (CALL_SUMMARY_PROVIDER). */
  readonly provider: SummaryProvider;
}

export const DEFAULT_SUMMARY_MODEL = "openai/gpt-oss-20b";
export const DEFAULT_SUMMARY_TIMEOUT_MS = 15_000;
export const MIN_SUMMARY_TIMEOUT_MS = 1_000;
export const MAX_SUMMARY_TIMEOUT_MS = 120_000;
export const DEFAULT_SUMMARY_PROVIDER: SummaryProvider = "groq";

export const SUMMARY_CONFIG_OFF: SummaryConfig = Object.freeze({
  enabled: false,
  model: DEFAULT_SUMMARY_MODEL,
  timeoutMs: DEFAULT_SUMMARY_TIMEOUT_MS,
  provider: DEFAULT_SUMMARY_PROVIDER,
});

/** A whole number written only with digits. "1.5", "-5", "1e3" and "abc" do not match. */
const DIGITS = /^\d+$/;

/** Returns undefined for a variable that is not set, is "" or has only spaces. */
function valueOf(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

function parseEnabled(raw: string | undefined): boolean {
  const value = valueOf(raw);
  if (value === undefined || value === "off") return false;
  if (value === "on") return true;
  throw new Error(`CALL_SUMMARY must be "on" or "off", not ${JSON.stringify(value)}`);
}

function parseTimeoutMs(raw: string | undefined): number {
  const value = valueOf(raw);
  if (value === undefined) return DEFAULT_SUMMARY_TIMEOUT_MS;
  const ms = DIGITS.test(value) ? Number(value) : Number.NaN;
  if (!(ms >= MIN_SUMMARY_TIMEOUT_MS && ms <= MAX_SUMMARY_TIMEOUT_MS)) {
    throw new Error(
      `CALL_SUMMARY_TIMEOUT_MS must be a whole number from ${MIN_SUMMARY_TIMEOUT_MS} to ${MAX_SUMMARY_TIMEOUT_MS}, not ${JSON.stringify(value)}`,
    );
  }
  return ms;
}

function parseProvider(raw: string | undefined): SummaryProvider {
  const value = valueOf(raw);
  if (value === undefined) return DEFAULT_SUMMARY_PROVIDER;
  const provider = SUMMARY_PROVIDERS.find((candidate) => candidate === value);
  if (provider === undefined) {
    throw new Error(`CALL_SUMMARY_PROVIDER must be "groq" or "local", not ${JSON.stringify(value)}`);
  }
  return provider;
}

/**
 * Parses the call summary config from environment variables (CALL_SUMMARY,
 * CALL_SUMMARY_MODEL, CALL_SUMMARY_TIMEOUT_MS, CALL_SUMMARY_PROVIDER). Throws an
 * Error that names the variable for a wrong value, also when CALL_SUMMARY is off.
 */
export function loadSummaryConfig(
  env: Record<string, string | undefined> = process.env,
): SummaryConfig {
  const enabled = parseEnabled(env.CALL_SUMMARY);
  const model = valueOf(env.CALL_SUMMARY_MODEL) ?? DEFAULT_SUMMARY_MODEL;
  const timeoutMs = parseTimeoutMs(env.CALL_SUMMARY_TIMEOUT_MS);
  const provider = parseProvider(env.CALL_SUMMARY_PROVIDER);
  return { enabled, model, timeoutMs, provider };
}
