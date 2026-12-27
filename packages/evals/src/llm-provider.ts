/**
 * The provider of the judge model or the caller model of a live eval run. The judge command and
 * the record command of the simulated caller share this module. It imports no server module, so
 * a run with no live request loads no adapter code.
 */

/**
 * The providers. "groq" (the default) sends the requests to Groq with a key. "local" sends them to
 * the local OpenAI-compatible server of `LOCAL_LLM_BASE_URL` (for example llama-server), with no
 * key and no daily limit.
 */
export const EVAL_LLM_PROVIDERS = ["groq", "local"] as const;
export type EvalLlmProvider = (typeof EVAL_LLM_PROVIDERS)[number];
export const DEFAULT_EVAL_LLM_PROVIDER: EvalLlmProvider = "groq";

/**
 * The environment variable with the URL of the local server. The server reads the same variable
 * for a local entry of `LLM_MODELS` and for `CALL_SUMMARY_PROVIDER=local`.
 */
export const LOCAL_LLM_BASE_URL_ENV = "LOCAL_LLM_BASE_URL";

/** Gives the provider of an option value, or `null` if the value is not a provider. */
export function parseEvalLlmProvider(value: string): EvalLlmProvider | null {
  return EVAL_LLM_PROVIDERS.find((provider) => provider === value) ?? null;
}

/**
 * Reads `LOCAL_LLM_BASE_URL` for a live run with the local provider. Gives the URL with no "/" at
 * the end, or the problem text with "No request was sent.". The value must be an http or https URL.
 * Only this function loads the URL check of the server, and it sends no request.
 */
export async function readLocalLlmBaseUrl(
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ readonly baseUrl: string; readonly problem: null } | { readonly baseUrl: null; readonly problem: string }> {
  const value = env[LOCAL_LLM_BASE_URL_ENV]?.trim() ?? "";
  if (value === "") {
    return { baseUrl: null, problem: `The environment variable ${LOCAL_LLM_BASE_URL_ENV} is not set. No request was sent.` };
  }
  const { parseLocalLlmBaseUrl } = await import("@amadeus/server/src/adapters/llm/local.js");
  try {
    return { baseUrl: parseLocalLlmBaseUrl(value), problem: null };
  } catch (err) {
    return { baseUrl: null, problem: `${err instanceof Error ? err.message : String(err)}\nNo request was sent.` };
  }
}
