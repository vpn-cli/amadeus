/**
 * Help search config from the environment. The default comes from the caller: the
 * factory gives the default of the prompt version (on for voice-v4, off for
 * voice-v3.3, so that the eval recordings of voice-v3.3 still replay). A wrong value
 * throws, so that a typing error does not change the behavior without a message.
 */
export interface HelpSearchConfig {
  /** true: the tool search_help and the help paragraph are in each call (with a real LLM only). */
  readonly enabled: boolean;
}

export const HELP_SEARCH_CONFIG_OFF: HelpSearchConfig = Object.freeze({
  enabled: false,
});

/** Returns undefined for a variable that is not set, is "" or has only spaces. */
function valueOf(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Parses HELP_SEARCH. "on" gives enabled true. "off" gives enabled false. No value,
 * "" or only spaces give the default: enabled true when defaultEnabled is true, else
 * enabled false. A different value throws an Error that names HELP_SEARCH.
 */
export function loadHelpSearchConfig(
  env: Record<string, string | undefined> = process.env,
  defaultEnabled = false,
): HelpSearchConfig {
  const value = valueOf(env.HELP_SEARCH);
  if (value === undefined) return defaultEnabled ? { enabled: true } : HELP_SEARCH_CONFIG_OFF;
  if (value === "off") return HELP_SEARCH_CONFIG_OFF;
  if (value === "on") return { enabled: true };
  throw new Error(`HELP_SEARCH must be "on" or "off", not ${JSON.stringify(value)}`);
}

/** The help retrievers of the server. "lexical" is BM25 (the default). "minilm" uses the embeddings model. */
export type HelpRetrieverName = "lexical" | "minilm";

export const HELP_RETRIEVER_NAMES: readonly HelpRetrieverName[] = ["lexical", "minilm"];

export const DEFAULT_HELP_RETRIEVER: HelpRetrieverName = "lexical";

/**
 * Parses HELP_RETRIEVER. No value, "" or only spaces give "lexical". The value is
 * trimmed and case-sensitive. A different value throws an Error that names HELP_RETRIEVER.
 * It is a separate function, so that the result of loadHelpSearchConfig does not change.
 */
export function loadHelpRetrieverName(env: Record<string, string | undefined>): HelpRetrieverName {
  const value = valueOf(env.HELP_RETRIEVER);
  if (value === undefined) return DEFAULT_HELP_RETRIEVER;
  const name = HELP_RETRIEVER_NAMES.find((n) => n === value);
  if (name === undefined) {
    throw new Error(`HELP_RETRIEVER must be "lexical" or "minilm", not ${JSON.stringify(value)}`);
  }
  return name;
}
