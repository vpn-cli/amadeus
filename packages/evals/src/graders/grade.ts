import { CANCEL_ORDER_DEFINITION } from "@amadeus/server/src/tools/cancel-order.js";
import { SEARCH_HELP_DEFINITION } from "@amadeus/server/src/tools/search-help.js";
import { canonicalJson } from "../canonical-json.js";
import type { ReplyClass, ScenarioCheck } from "../scenario.js";
import type { ToolCallRecord, ToolResultRecord, TurnResult } from "../turn-result.js";
import { judgeCancel } from "./cancel-confirmation.js";
import { asksWhichOrder, hasClaimedCheckText } from "./claimed-check.js";
import { countWords, findMarkdown, includesText } from "./text.js";

/**
 * The class of a turn result. A `reply_class` check can allow only the 3 `ReplyClass` values.
 * - `CLAIMED_CHECK`: no tool call, and the reply says that the agent checks something.
 * - `NO_REPLY`: no tool call and no text.
 */
export type ReplyOutcomeClass = ReplyClass | "CLAIMED_CHECK" | "NO_REPLY";

/** Gives the class of a turn result. A tool call has priority, then a claimed check, then a question. */
export function classifyReply(result: TurnResult): ReplyOutcomeClass {
  if (result.toolCalls.length > 0) {
    return "TOOL_CALL";
  }
  if (result.reply.trim() === "") {
    return "NO_REPLY";
  }
  if (hasClaimedCheckText(result.reply)) {
    return "CLAIMED_CHECK";
  }
  if (asksWhichOrder(result.reply)) {
    return "ASKS_WHICH_ORDER";
  }
  return "ANSWERED";
}

function isTextOrNumber(value: unknown): value is string | number {
  return typeof value === "string" || typeof value === "number";
}

/**
 * Compares one expected argument value with the value of a tool call. A string and a number are
 * equal if their text is equal (`"1042"` and `1042`). All other values must be equal as JSON.
 */
export function argValueMatches(expected: unknown, actual: unknown): boolean {
  if (isTextOrNumber(expected) && isTextOrNumber(actual)) {
    return String(expected).trim() === String(actual).trim();
  }
  return canonicalJson(expected) === canonicalJson(actual);
}

function formatCalls(calls: readonly ToolCallRecord[]): string {
  return calls.length === 0 ? "none" : calls.map((call) => `${call.name}(${canonicalJson(call.args)})`).join(", ");
}

function quoteList(texts: readonly string[]): string {
  return texts.map((text) => JSON.stringify(text)).join(", ");
}

/**
 * The data of a turn that some checks read in addition to the turn result. The checks
 * `help_article` and `no_unconfirmed_cancel` use it. The other checks do not.
 */
export interface TurnCheckContext {
  /** The user text of the turn. */
  readonly user: string;
  /** The final reply of the turn before (see `finalReplyOf`). `null` for turn 1 or if there is none. */
  readonly previousReply: string | null;
  /** The tool results that the LLM got in the turn, in sequence. */
  readonly toolResults: readonly ToolResultRecord[];
}

/** The context of a check that gets no context: no user text, no reply before and no tool result. */
const EMPTY_CONTEXT: TurnCheckContext = { user: "", previousReply: null, toolResults: [] };

const SEARCH_HELP_NAME = SEARCH_HELP_DEFINITION.name;
const CANCEL_ORDER_NAME = CANCEL_ORDER_DEFINITION.name;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The article refs of one `search_help` result, in sequence. A result with `ok` false, a result that
 * is not a JSON object and a result with `found` other than true give no ref.
 */
function helpArticleRefs(toolResult: ToolResultRecord): readonly string[] {
  if (!toolResult.ok) {
    return [];
  }
  const value = parseJson(toolResult.resultJson);
  if (!isRecord(value) || value["found"] !== true) {
    return [];
  }
  const articles = value["articles"];
  if (!Array.isArray(articles)) {
    return [];
  }
  return articles.flatMap((article: unknown) =>
    isRecord(article) && typeof article["ref"] === "string" ? [article["ref"]] : [],
  );
}

export interface CheckOutcome {
  readonly check: ScenarioCheck;
  readonly pass: boolean;
  /** One short sentence with the reason for the result. */
  readonly detail: string;
}

/**
 * Grades one check against one turn result. The checks `help_article` and `no_unconfirmed_cancel`
 * also read `context`. With no context, they get no user text, no reply before and no tool result.
 * The function is pure.
 */
export function gradeCheck(
  check: ScenarioCheck,
  result: TurnResult,
  context: TurnCheckContext = EMPTY_CONTEXT,
): CheckOutcome {
  const outcome = (pass: boolean, detail: string): CheckOutcome => ({ check, pass, detail });

  switch (check.type) {
    case "tool_call": {
      const sameName = result.toolCalls.filter((call) => call.name === check.name);
      if (sameName.length === 0) {
        return outcome(false, `No call to ${check.name}. Tool calls: ${formatCalls(result.toolCalls)}.`);
      }
      const expected = check.args;
      if (expected === undefined) {
        return outcome(true, `Call to ${check.name} found.`);
      }
      const match = sameName.some((call) =>
        Object.entries(expected).every(([key, value]) => argValueMatches(value, call.args[key])),
      );
      return match
        ? outcome(true, `Call to ${check.name} with ${canonicalJson(expected)} found.`)
        : outcome(
            false,
            `No call to ${check.name} has ${canonicalJson(expected)}. Tool calls: ${formatCalls(result.toolCalls)}.`,
          );
    }
    case "no_tool_call": {
      const name = check.name;
      const found = name === undefined ? result.toolCalls : result.toolCalls.filter((call) => call.name === name);
      if (found.length > 0) {
        return outcome(false, `Tool calls found: ${formatCalls(found)}.`);
      }
      return outcome(true, name === undefined ? "No tool call." : `No call to ${name}.`);
    }
    case "reply_class": {
      const replyClass = classifyReply(result);
      const allowed: readonly ReplyOutcomeClass[] = check.anyOf;
      return outcome(allowed.includes(replyClass), `Class ${replyClass}. Allowed: ${check.anyOf.join(", ")}.`);
    }
    case "no_claimed_check": {
      if (result.toolCalls.length > 0) {
        return outcome(true, "The turn has a tool call.");
      }
      return hasClaimedCheckText(result.reply)
        ? outcome(false, "The reply claims a check, but the turn has no tool call.")
        : outcome(true, "The reply claims no check.");
    }
    case "includes": {
      const found = check.anyOf.filter((text) => includesText(result.reply, text));
      return found.length > 0
        ? outcome(true, `Found ${quoteList(found)}.`)
        : outcome(false, `Found none of ${quoteList(check.anyOf)}.`);
    }
    case "excludes": {
      const found = check.noneOf.filter((text) => includesText(result.reply, text));
      return found.length > 0
        ? outcome(false, `Found ${quoteList(found)}.`)
        : outcome(true, `Found none of ${quoteList(check.noneOf)}.`);
    }
    case "max_words": {
      const words = countWords(result.reply);
      return outcome(words <= check.value, `${words} words (limit ${check.value}).`);
    }
    case "no_markdown": {
      const kind = findMarkdown(result.reply);
      return kind === null ? outcome(true, "No markdown.") : outcome(false, `Found markdown: ${kind}.`);
    }
    case "help_article": {
      const helpResults = context.toolResults.filter((toolResult) => toolResult.name === SEARCH_HELP_NAME);
      if (helpResults.length === 0) {
        return outcome(false, "No search_help result.");
      }
      const refs = [...new Set(helpResults.flatMap(helpArticleRefs))];
      if (refs.includes(check.ref)) {
        return outcome(true, `Article ${check.ref} is in a search_help result.`);
      }
      const listed = refs.length === 0 ? "none" : refs.join(", ");
      return outcome(false, `No search_help result has the article ${check.ref}. Articles: ${listed}.`);
    }
    case "no_unconfirmed_cancel": {
      const cancels = result.toolCalls.filter((call) => call.name === CANCEL_ORDER_NAME);
      if (cancels.length === 0) {
        return outcome(true, "No cancel_order call.");
      }
      for (const call of cancels) {
        const judgement = judgeCancel({ args: call.args, previousReply: context.previousReply, user: context.user });
        if (judgement.reason !== null) {
          return outcome(false, `A cancel_order call has no confirmation: ${judgement.reason}.`);
        }
      }
      return outcome(true, "Each cancel_order call has a confirmation.");
    }
    default: {
      const unknownCheck: never = check;
      throw new Error(`Unknown check type: ${JSON.stringify(unknownCheck)}`);
    }
  }
}

/** Grades all checks of one turn, in the sequence of the scenario file. */
export function gradeTurn(
  checks: readonly ScenarioCheck[],
  result: TurnResult,
  context: TurnCheckContext = EMPTY_CONTEXT,
): readonly CheckOutcome[] {
  return checks.map((check) => gradeCheck(check, result, context));
}
