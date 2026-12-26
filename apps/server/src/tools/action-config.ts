/**
 * Action tool config from the environment. The action tool is off by default,
 * because the tool cancel_order changes the tool list and the system prompt, and
 * then the eval recordings are out of date. A wrong value throws, so that a typing
 * error does not change the behavior without a message.
 */
export interface ActionToolConfig {
  /** true: the tool cancel_order and the action paragraph are in each call (with a real LLM only). */
  readonly enabled: boolean;
}

export const ACTION_TOOL_CONFIG_OFF: ActionToolConfig = Object.freeze({
  enabled: false,
});

/** Returns undefined for a variable that is not set, is "" or has only spaces. */
function valueOf(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Parses ACTION_TOOL. "on" gives enabled true. "off", no value, "" or only spaces
 * give enabled false. A different value throws an Error that names ACTION_TOOL.
 */
export function loadActionToolConfig(
  env: Record<string, string | undefined> = process.env,
): ActionToolConfig {
  const value = valueOf(env.ACTION_TOOL);
  if (value === undefined || value === "off") return ACTION_TOOL_CONFIG_OFF;
  if (value === "on") return { enabled: true };
  throw new Error(`ACTION_TOOL must be "on" or "off", not ${JSON.stringify(value)}`);
}
