import type { LlmMessage, ToolContext, ToolExecutor } from "../adapters/types.js";

// Pure guard for the spoken confirmation of an action (run 20261225-0820-action, subtask S1).
// The guard permits an action on an order only if the agent reply of the turn before asked
// to cancel this order ID, and the user text of this turn is a yes.
// This file has no I/O, no timer, no clock, no random value and no environment value.

/** The inputs of the guard. The runtime gets them from the turn; ToolContext does not change. */
export interface SpokenConfirmationInput {
  readonly orderId: string;
  readonly previousAgentReply: string | null;
  readonly userText: string;
  /** True when the user text can have words of the agent (SessionContext.turnMayBeEcho). */
  readonly mayBeEcho?: boolean;
}

export type SpokenConfirmationRefusal =
  | "no_question"
  | "order_id_not_in_question"
  | "not_yes"
  | "echo_in_answer";

export type SpokenConfirmationDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: SpokenConfirmationRefusal };

/** The texts of the turn that the runtime gives to a confirming tool executor. */
export interface TurnConfirmationInputs {
  readonly previousAgentReply: string | null;
  readonly userText: string;
  readonly mayBeEcho?: boolean;
}

/** A tool executor that has tools that need a spoken confirmation before they run. */
export interface ConfirmingToolExecutor extends ToolExecutor {
  requiresConfirmation(name: string): boolean;
  executeWithConfirmation(
    name: string,
    argumentsJson: string,
    ctx: ToolContext,
    turn: TurnConfirmationInputs,
  ): Promise<unknown>;
}

/** The words that a yes starts with. Each entry is a sequence of tokens. */
export const YES_STARTS: readonly (readonly string[])[] = [
  ["yes"],
  ["yeah"],
  ["yep"],
  ["yup"],
  ["sure"],
  ["correct"],
  ["confirm"],
  ["confirmed"],
  ["absolutely"],
  ["definitely"],
  ["affirmative"],
  ["go", "ahead"],
  ["i", "confirm"],
  ["that's", "right"],
  ["that's", "correct"],
];

/** The words that can come after the start of a yes. A different word makes the text not a yes. */
export const YES_TAIL_WORDS: readonly string[] = [
  "yes",
  "yeah",
  "yep",
  "yup",
  "sure",
  "correct",
  "right",
  "ok",
  "okay",
  "confirm",
  "confirmed",
  "absolutely",
  "definitely",
  "please",
  "go",
  "ahead",
  "cancel",
  "it",
  "the",
  "order",
  "number",
  "thanks",
  "thank",
  "you",
  "i",
  "and",
  "that's",
];

/** The filler words that the tokens of the user text do not include. */
export const YES_FILLER_WORDS: readonly string[] = ["um", "uh", "er", "erm", "ah", "oh", "hmm", "mm", "well"];

/** White space, U+002D and U+2010 to U+2015. */
const ORDER_ID_SEPARATORS = /[\s\u002D\u2010-\u2015]/g;
/** A run of white space, commas, hyphens and dashes between 2 digits. */
const DIGIT_SEPARATORS = /(?<=\d)[\s,\u002D\u2010-\u2015]+(?=\d)/g;
const DIGITS_ONLY = /^[0-9]+$/;

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The order ID in the form that the guard compares. It removes the white space at the start and the end,
 * then one `#` at the start, then each white-space character, hyphen and dash. The case does not change.
 */
export function confirmationOrderId(raw: string): string {
  return raw.trim().replace(/^#/, "").replace(ORDER_ID_SEPARATORS, "");
}

/** true only if the reply has a word that starts with "cancel" and the word "yes". */
export function replyAsksToCancel(reply: string): boolean {
  return /\bcancel/i.test(reply) && /\byes\b/i.test(reply);
}

/** true only if the reply names the order ID as a full token, also when the digits are spoken one by one. */
export function replyNamesOrderId(reply: string, orderId: string): boolean {
  const id = confirmationOrderId(orderId).toLowerCase();
  if (id === "") return false;
  const pattern = new RegExp(`(?<![a-z0-9])${escapeRegExp(id)}(?![a-z0-9])`);
  const lower = reply.toLowerCase();
  if (pattern.test(lower)) return true;
  return pattern.test(lower.replace(DIGIT_SEPARATORS, ""));
}

function yesTokens(userText: string): string[] {
  return userText
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .split(/[^a-z0-9']+/)
    .map((token) => token.replace(/^'+|'+$/g, ""))
    .filter((token) => token !== "" && !YES_FILLER_WORDS.includes(token));
}

/**
 * true only if the user text is a yes: it starts with an entry of YES_STARTS, and each token after it is
 * a word of YES_TAIL_WORDS or a part of the order ID. The parts of the order ID together must be the order ID.
 */
export function isSpokenYes(userText: string, orderId: string): boolean {
  const tokens = yesTokens(userText);
  if (tokens.length === 0) return false;
  const start = YES_STARTS.find((words) => words.every((word, index) => tokens[index] === word));
  if (start === undefined) return false;
  const id = confirmationOrderId(orderId).toLowerCase();
  const idTokens: string[] = [];
  for (const token of tokens.slice(start.length)) {
    if (DIGITS_ONLY.test(token) || (id !== "" && token === id)) {
      idTokens.push(token);
    } else if (!YES_TAIL_WORDS.includes(token)) {
      return false;
    }
  }
  if (idTokens.length > 0 && idTokens.join("") !== id) return false;
  return true;
}

function hasYesWithoutNo(userText: string): boolean {
  const tokens = yesTokens(userText);
  return (
    tokens.includes("yes") &&
    !tokens.some((token) => ["no", "not", "never", "stop", "wait"].includes(token) || token.endsWith("n't"))
  );
}

/** The guard. The sequence of the checks is fixed: question, order ID, yes, echo. */
export function checkSpokenConfirmation(input: SpokenConfirmationInput): SpokenConfirmationDecision {
  const reply = input.previousAgentReply;
  if (reply === null || reply.trim() === "" || !replyAsksToCancel(reply)) {
    return { allowed: false, reason: "no_question" };
  }
  if (!replyNamesOrderId(reply, input.orderId)) {
    return { allowed: false, reason: "order_id_not_in_question" };
  }
  if (!isSpokenYes(input.userText, input.orderId)) {
    // "Say yes to the yes." can be an echo and the yes of the caller. Then the agent asks again.
    const isUnclear = input.mayBeEcho === true && hasYesWithoutNo(input.userText);
    return { allowed: false, reason: isUnclear ? "echo_in_answer" : "not_yes" };
  }
  if (input.mayBeEcho === true) {
    return { allowed: false, reason: "echo_in_answer" };
  }
  return { allowed: true };
}

/**
 * The agent reply of the turn before. Only the last message counts: it must be an assistant message
 * with no tool_calls field and with a text that is not only white space. In each other case: null.
 */
export function previousAgentReplyOf(history: readonly LlmMessage[]): string | null {
  const last = history[history.length - 1];
  if (last === undefined || last.role !== "assistant" || last.tool_calls !== undefined) return null;
  if (typeof last.content !== "string" || last.content.trim() === "") return null;
  return last.content;
}

/** true only if the executor has the 2 confirmation methods as functions. */
export function isConfirmingToolExecutor(executor: ToolExecutor): executor is ConfirmingToolExecutor {
  const candidate = executor as Partial<ConfirmingToolExecutor>;
  return (
    typeof candidate.requiresConfirmation === "function" &&
    typeof candidate.executeWithConfirmation === "function"
  );
}
