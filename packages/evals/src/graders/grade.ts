import type { ReplyClass, ScenarioCheck } from "../scenario.js";
import type { ToolCallRecord, TurnResult } from "../turn-result.js";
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

/** JSON text with the keys of each object in sorted sequence, so two equal values give equal text. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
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

export interface CheckOutcome {
  readonly check: ScenarioCheck;
  readonly pass: boolean;
  /** One short sentence with the reason for the result. */
  readonly detail: string;
}

/** Grades one check against one turn result. The function is pure. */
export function gradeCheck(check: ScenarioCheck, result: TurnResult): CheckOutcome {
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
    default: {
      const unknownCheck: never = check;
      throw new Error(`Unknown check type: ${JSON.stringify(unknownCheck)}`);
    }
  }
}

/** Grades all checks of one turn, in the sequence of the scenario file. */
export function gradeTurn(checks: readonly ScenarioCheck[], result: TurnResult): readonly CheckOutcome[] {
  return checks.map((check) => gradeCheck(check, result));
}
