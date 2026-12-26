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

/** The paragraph of the action tool `cancel_order` (1 line). It is in the system prompt only when the action tool is on. */
export const ACTION_TOOL_PROMPT_PARAGRAPH =
  "Cancel an order: You can cancel an order with cancel_order. Before you call cancel_order, say the order ID again and ask the user to say yes, in this form: \"You want to cancel order <order ID>. Say yes to confirm.\" Call cancel_order only when your last reply asked this question for the same order ID and the user then said yes. If the user does not say yes, do not call cancel_order, and tell the user that the order is not cancelled. Say that an order is cancelled only when the tool result says that it is cancelled.";

export const ACTION_TOOL_PROMPT_VERSION = "voice-v3.3+action-v1" as const;
export const HELP_ACTION_PROMPT_VERSION = "voice-v3.3+help-v1+action-v1" as const;

/** G31: the prompt version voice-v4 (live call 3). voice-v3.3 stays the default of selectSystemPrompt. */
export const PROMPT_VERSION_V4 = "voice-v4" as const;

/** The names of the prompt versions that a call can select. */
export type PromptVersionName = "voice-v3.3" | "voice-v4";
export const PROMPT_VERSION_NAMES: readonly PromptVersionName[] = ["voice-v3.3", "voice-v4"];

/** The reactions that voice-v4 permits, each at most REACTION_MAX_WORDS words (pretool-lead-in.ts). */
export const VOICE_V4_REACTION_EXAMPLES: readonly string[] = ["Good news!", "Done.", "Sorry about that."];

/**
 * The base system prompt of voice-v4. A short reaction only for good news, a done action or an apology.
 * The time line and the known order IDs line are not in it: they come in a system message after the
 * history (see buildContextLines), so that the start of the request stays the same for a prompt cache.
 */
export const BASE_SYSTEM_PROMPT_V4 = `You are a friendly voice support agent for an online shop. Your replies are spoken aloud. Use one or two short, natural sentences in plain text, with no lists, markdown, emojis or symbols.

Reactions: Start with a short reaction only when it fits: "Good news!" for good news, "Done." for a finished action, or "Sorry about that." for an apology. Never start with a reaction before a question, a refusal, or when you do not know the answer.

Orders: When the user asks about an order for the first time, or asks for an update, call get_order_status at once. If an earlier reply in this call gave the answer, you may answer from it. Never say that you will check, are checking or need to check unless you call the tool in the same reply. If you do not know which order the user means, ask.

Time: The last system message gives the current local time and the order IDs of this call. Use it for the time, the date and the day. Do not guess them. Never ask for a timezone.`;

/** The help paragraph of voice-v4 (1 line). It is in the system prompt only when the help search is on. */
export const HELP_SEARCH_PROMPT_PARAGRAPH_V4 =
  "Help articles: For a question about how the shop works (delivery, returns, refunds, payment, warranty, the account), call search_help. Answer only from the articles in the tool result. If it has no article, say that you do not have that information. Never invent a policy.";

/** The action paragraph of voice-v4 (1 line). It is in the system prompt only when the action tool is on. */
export const ACTION_TOOL_PROMPT_PARAGRAPH_V4 =
  "Cancel an order: Before you call cancel_order, say the order ID again in this form: \"You want to cancel order <order ID>. Say yes to confirm.\" Call cancel_order only if your last reply asked this for the same order ID and the user said yes. If not, do not call it, and say that the order is not cancelled. Say that an order is cancelled only when the tool result says so.";

export const HELP_SEARCH_PROMPT_VERSION_V4 = "voice-v4+help-v2" as const;
export const ACTION_TOOL_PROMPT_VERSION_V4 = "voice-v4+action-v2" as const;
export const HELP_ACTION_PROMPT_VERSION_V4 = "voice-v4+help-v2+action-v2" as const;

/**
 * Where the time line and the known order IDs line go in an LLM request:
 * - `system_end`: at the end of the system prompt (G19, voice-v3.3);
 * - `before_user`: in a second system message after the history and before the user message (G31, voice-v4).
 */
export type ContextPlacement = "system_end" | "before_user";

export interface SystemPromptSelection {
  readonly systemPrompt: string;
  readonly promptVersion: string;
}

function selectSystemPromptV4(helpSearch: boolean, action: boolean): SystemPromptSelection {
  const help = helpSearch ? `\n\n${HELP_SEARCH_PROMPT_PARAGRAPH_V4}` : "";
  const actionText = action ? `\n\n${ACTION_TOOL_PROMPT_PARAGRAPH_V4}` : "";
  const promptVersion = action
    ? helpSearch ? HELP_ACTION_PROMPT_VERSION_V4 : ACTION_TOOL_PROMPT_VERSION_V4
    : helpSearch ? HELP_SEARCH_PROMPT_VERSION_V4 : PROMPT_VERSION_V4;
  return { systemPrompt: `${BASE_SYSTEM_PROMPT_V4}${help}${actionText}`, promptVersion };
}

/**
 * Gives the base system prompt and its version. With the help search on, it adds
 * the help paragraph after a blank line. With the action tool on, it adds the action
 * paragraph after a blank line, after the help paragraph. With both off (or the action
 * tool not given), the result is byte-identical to the base prompt.
 * With no version (or "voice-v3.3"), the result is the voice-v3.3 prompt, as before. With
 * "voice-v4", the same rule applies to the voice-v4 texts.
 */
export function selectSystemPrompt(options: {
  readonly helpSearch: boolean;
  readonly actionTool?: boolean;
  readonly version?: PromptVersionName;
}): SystemPromptSelection {
  const action = options.actionTool === true;
  if (options.version === PROMPT_VERSION_V4) {
    return selectSystemPromptV4(options.helpSearch, action);
  }
  if (!options.helpSearch && !action) {
    return { systemPrompt: BASE_SYSTEM_PROMPT_V3, promptVersion: PROMPT_VERSION };
  }
  const help = options.helpSearch ? `\n\n${HELP_SEARCH_PROMPT_PARAGRAPH}` : "";
  const actionText = action ? `\n\n${ACTION_TOOL_PROMPT_PARAGRAPH}` : "";
  const promptVersion = action
    ? options.helpSearch ? HELP_ACTION_PROMPT_VERSION : ACTION_TOOL_PROMPT_VERSION
    : HELP_SEARCH_PROMPT_VERSION;
  return { systemPrompt: `${BASE_SYSTEM_PROMPT_V3}${help}${actionText}`, promptVersion };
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
 * The lines that change during a call: the G19 local-time line, then the G20 known-order-ids
 * line when there is a known order ID.
 */
export function buildContextLines(
  timezone: string,
  wallNowMs: number,
  knownOrderIds: readonly string[] = [],
): string {
  const timeLine = formatCurrentLocalTimeLine(timezone, wallNowMs);
  const idsLine = formatKnownOrderIdsLine(knownOrderIds);
  return idsLine === null ? timeLine : `${timeLine}\n${idsLine}`;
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
  return `${basePrompt}\n\n${buildContextLines(timezone, wallNowMs, knownOrderIds)}`;
}
