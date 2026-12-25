import { formatKnownOrderIdsLine } from "./order-intent.js";

const SYSTEM_PROMPT_V1 =
  "You are a concise voice support assistant. Reply in one or two short natural spoken sentences using plain text only, with no markdown, symbols, or lists.";

const SYSTEM_PROMPT_V2 =
  `${SYSTEM_PROMPT_V1} You can use tools. When the user asks for the time or date, or about an order, call the matching tool immediately. Never ask for a timezone; the time tool defaults to the user's local timezone. Never say you are checking something unless you call the tool in the same reply.`;

export const PROMPT_VERSION = "voice-v3.3" as const;

export const BASE_SYSTEM_PROMPT_V3 = `${SYSTEM_PROMPT_V2}

Speaking style: Your replies are spoken aloud. Use short, natural sentences and contractions, like a friendly person on a phone call. Do not use lists, markdown, emojis, or symbols. Keep most replies to one or two sentences.

Personality: You are warm, upbeat and a little playful, like a friendly support agent who enjoys helping. Start most replies with a very short reaction of two to four words, for example "Good news!", "Sure thing.", or "Got it.", then give the answer. Vary your wording, and do not repeat the same sentence shape twice in a row.

Time and date: The current local time is given at the end of these instructions. Use it for questions about the time, the date, or the day. Do not guess a time or a date.

Orders: When the user asks about an order for the first time, or asks you to check it again or for an update, call get_order_status. If an earlier reply in this call already gave the answer, you may answer from it. Do not say that you need to check, will check, or are checking an order. Either call get_order_status, answer, or ask which order the user means.`;

/** The paragraph of the help search (1 line). It is in the system prompt only when the help search is on. */
export const HELP_SEARCH_PROMPT_PARAGRAPH =
  "Help articles: When the user asks how the shop works, for example about delivery, returns, refunds, payment, warranty or the account, call search_help with the question. Answer only from the articles in the tool result. If the tool result has no article, say that you do not have that information. Do not invent a policy.";

export const HELP_SEARCH_PROMPT_VERSION = "voice-v3.3+help-v1" as const;

export interface SystemPromptSelection {
  readonly systemPrompt: string;
  readonly promptVersion: string;
}

/**
 * Gives the base system prompt and its version. With the help search on, it adds
 * the help paragraph after a blank line, and it gives the help prompt version.
 * With the help search off, the result is byte-identical to the base prompt.
 */
export function selectSystemPrompt(options: {
  readonly helpSearch: boolean;
}): SystemPromptSelection {
  if (!options.helpSearch) {
    return { systemPrompt: BASE_SYSTEM_PROMPT_V3, promptVersion: PROMPT_VERSION };
  }
  return {
    systemPrompt: `${BASE_SYSTEM_PROMPT_V3}\n\n${HELP_SEARCH_PROMPT_PARAGRAPH}`,
    promptVersion: HELP_SEARCH_PROMPT_VERSION,
  };
}

/**
 * Validates an IANA timezone string, falling back to `"UTC"` if empty or invalid.
 */
export function resolveValidTimeZone(requested: string): string {
  const candidate = requested.trim() || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: candidate });
    return candidate;
  } catch {
    return "UTC";
  }
}

/**
 * Pure formatter for the G19 system prompt local-time line:
 * `Current local time: <Weekday>, <d Month yyyy>, <h:mm AM/PM> (<IANA timezone>).`
 */
export function formatCurrentLocalTimeLine(
  timezone: string,
  wallNowMs: number,
): string {
  const resolvedTz = resolveValidTimeZone(timezone);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: resolvedTz,
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(wallNowMs);

  const byType = new Map<string, string>();
  for (const part of parts) {
    if (part.type !== "literal") {
      byType.set(part.type, part.value);
    }
  }

  const weekday = byType.get("weekday") ?? "";
  const day = byType.get("day") ?? "";
  const month = byType.get("month") ?? "";
  const year = byType.get("year") ?? "";
  const hour = byType.get("hour") ?? "";
  const minute = byType.get("minute") ?? "";
  const dayPeriod = (byType.get("dayPeriod") ?? "").toUpperCase();

  return `Current local time: ${weekday}, ${day} ${month} ${year}, ${hour}:${minute} ${dayPeriod} (${resolvedTz}).`;
}

/**
 * Appends the G19 local-time line (and G20 known-order-ids line when present) to the end of `basePrompt`.
 */
export function buildSystemPromptWithTime(
  basePrompt: string,
  timezone: string,
  wallNowMs: number,
  knownOrderIds: readonly string[] = [],
): string {
  const timeLine = formatCurrentLocalTimeLine(timezone, wallNowMs);
  const idsLine = formatKnownOrderIdsLine(knownOrderIds);
  return idsLine === null
    ? `${basePrompt}\n\n${timeLine}`
    : `${basePrompt}\n\n${timeLine}\n${idsLine}`;
}
