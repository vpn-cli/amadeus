/**
 * Help search config from the environment. The help search is off by default,
 * because the tool search_help changes the tool list and the system prompt, and
 * then the eval recordings are out of date. A wrong value throws, so that a typing
 * error does not change the behavior without a message.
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
 * Parses HELP_SEARCH. "on" gives enabled true. "off", no value, "" or only spaces
 * give enabled false. A different value throws an Error that names HELP_SEARCH.
 */
export function loadHelpSearchConfig(
  env: Record<string, string | undefined> = process.env,
): HelpSearchConfig {
  const value = valueOf(env.HELP_SEARCH);
  if (value === undefined || value === "off") return HELP_SEARCH_CONFIG_OFF;
  if (value === "on") return { enabled: true };
  throw new Error(`HELP_SEARCH must be "on" or "off", not ${JSON.stringify(value)}`);
}
