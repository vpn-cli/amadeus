import type { TranscriptItem, TranscriptToolCall } from "@amadeus/protocol";
import { parseSummaryReply } from "@amadeus/server/src/summary/parse.js";
import type { CallSummaryOrder } from "@amadeus/server/src/summary/types.js";

/**
 * The checks of the summary quality eval. Pure code: each check is a function of the transcript
 * and the reply text. The reply is parsed with the parser of the server, so the eval and the
 * server accept the same replies.
 *
 * - Rule A (no missed order): each found order is in the orders list of the summary.
 * - Rule B (no invented order): each order ID of the summary occurs in the transcript.
 * - Rule C (status): the summary status of a found order contains the status of the tool result,
 *   with no negation word just before it.
 * - Rule D (not_found order): a listed not_found order has status null or a "not found" status.
 * - Rule E (valid reply): the parser of the server accepts the reply.
 */

const TOOL_GET_ORDER_STATUS = "get_order_status";
const TOOL_CANCEL_ORDER = "cancel_order";
const CANCELLED_STATUS = "cancelled";
const NOT_FOUND_STATUS = "not found";

/** The compare key of an order ID: upper case, with letters and digits only. */
export function normalizeOrderKey(id: string): string {
  return id.toUpperCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/**
 * The compare text of a status: lower case words, with one space between them. The US spelling
 * "canceled" becomes "cancelled", the spelling of the tool results.
 */
export function normalizeStatusText(status: string): string {
  return status
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\bcanceled\b/g, "cancelled");
}

/** True if `status` contains the whole words of `part`. An empty `part` gives false. */
export function statusContains(status: string, part: string): boolean {
  const needle = normalizeStatusText(part);
  if (needle === "") return false;
  return ` ${normalizeStatusText(status)} `.includes(` ${needle} `);
}

/** The words that negate a status. statusAffirms first changes the ending "n't" to the word "not". */
const NEGATION_WORDS: ReadonlySet<string> = new Set([
  "not",
  "no",
  "never",
  "cannot",
  "isn",
  "isnt",
  "wasn",
  "wasnt",
  "hasn",
  "hasnt",
]);
const NEGATION_ENDING = /n['\u2019]t\b/giu;

/**
 * True if `status` contains the whole words of `part`, and no negation word is in the 2 words before
 * that match. Thus "not delivered" and "not yet delivered" do not affirm "delivered", and "can't be
 * cancelled" does not affirm "cancelled". Rule C uses it.
 */
export function statusAffirms(status: string, part: string): boolean {
  const needle = normalizeStatusText(part).split(" ").filter((word) => word !== "");
  if (needle.length === 0) return false;
  const words = normalizeStatusText(status.replace(NEGATION_ENDING, " not")).split(" ").filter((word) => word !== "");
  for (let start = 0; start + needle.length <= words.length; start += 1) {
    if (!needle.every((word, offset) => words[start + offset] === word)) continue;
    const before = words.slice(Math.max(0, start - 2), start);
    if (!before.some((word) => NEGATION_WORDS.has(word))) return true;
  }
  return false;
}

export interface ToolOrders {
  /** The found orders. The key is normalizeOrderKey(orderId). */
  readonly found: ReadonlyMap<string, { readonly orderId: string; readonly status: string }>;
  /** The not_found orders. The key is normalizeOrderKey(orderId). A found key is never here. */
  readonly notFound: ReadonlyMap<string, { readonly orderId: string }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** The order ID of a tool call: the field order_id of the result, else of the arguments, else null. */
function orderIdOf(call: TranscriptToolCall): string | null {
  return (
    (isRecord(call.result) ? nonEmptyString(call.result["order_id"]) : null) ??
    (isRecord(call.args) ? nonEmptyString(call.args["order_id"]) : null)
  );
}

/**
 * The found orders and the not_found orders of a transcript. A get_order_status result with a status
 * gives a found order. A cancel_order result with `cancelled` true gives a found order with the status
 * "cancelled". If one order has 2 such results, the later result wins.
 */
export function toolOrdersOf(transcript: readonly TranscriptItem[]): ToolOrders {
  const found = new Map<string, { readonly orderId: string; readonly status: string }>();
  const notFound = new Map<string, { readonly orderId: string }>();
  for (const item of transcript) {
    for (const call of item.tool_calls) {
      const orderId = orderIdOf(call);
      if (orderId === null || !isRecord(call.result)) continue;
      const result = call.result;
      const key = normalizeOrderKey(orderId);
      if (call.name === TOOL_CANCEL_ORDER) {
        // A refused cancel (cancelled false) gives no status of the order.
        if (call.ok && result["cancelled"] === true) {
          found.set(key, { orderId, status: CANCELLED_STATUS });
          notFound.delete(key);
        }
        continue;
      }
      if (call.name !== TOOL_GET_ORDER_STATUS) continue;
      const status = result["status"];
      if (call.ok && result["found"] === true && typeof status === "string") {
        found.set(key, { orderId, status });
        notFound.delete(key);
      } else if (result["found"] === false && !found.has(key)) {
        notFound.set(key, { orderId });
      }
    }
  }
  return { found, notFound };
}

const TOKEN = /[\p{L}\p{N}]+/gu;

function tokensOf(source: string): string[] {
  return (source.match(TOKEN) ?? []).map(normalizeOrderKey).filter((token) => token !== "");
}

const HYPHEN_ID = /[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)+/gu;

/**
 * True if the source has the ID in the same hyphen form, for example "AB-77". This is no join: the
 * text itself has the parts as one ID.
 */
function hyphenIdOccurs(source: string, orderId: string): boolean {
  const written = orderId.trim().replace(/^#/, "").toUpperCase();
  return (source.match(HYPHEN_ID) ?? []).some((id) => id.toUpperCase() === written);
}

function sourcesOf(transcript: readonly TranscriptItem[]): string[] {
  const sources: string[] = [];
  for (const item of transcript) {
    sources.push(item.text);
    if (typeof item.spoken_text === "string") sources.push(item.spoken_text);
    for (const call of item.tool_calls) {
      const args = JSON.stringify(call.args) as string | undefined;
      if (args !== undefined) sources.push(args);
    }
  }
  return sources;
}

/** True if the join of consecutive tokens of one source equals `key`. */
function joinedTokensEqual(tokens: readonly string[], key: string): boolean {
  for (let start = 0; start < tokens.length; start += 1) {
    let joined = "";
    for (let end = start; end < tokens.length; end += 1) {
      joined += tokens[end] ?? "";
      if (joined === key) return true;
      if (!key.startsWith(joined)) break;
    }
  }
  return false;
}

/** The keys of the order IDs of all tool calls: the field order_id of the arguments and of the result. */
function toolCallOrderKeys(transcript: readonly TranscriptItem[]): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const item of transcript) {
    for (const call of item.tool_calls) {
      for (const source of [call.args, call.result]) {
        const orderId = isRecord(source) ? nonEmptyString(source["order_id"]) : null;
        if (orderId !== null) keys.add(normalizeOrderKey(orderId));
      }
    }
  }
  return keys;
}

/**
 * True if the order ID occurs in the transcript: in an item text, in an item spoken_text or in
 * the JSON text of the arguments of a tool call. The tokens of a source join only if the joined key
 * is the order ID of a tool call of the transcript. Thus "451289" occurs in "order 451 289" if a tool
 * call has 451289, but "10421089" does not occur in "Orders 1042 1089". An ID with hyphens also
 * occurs if a source has the same hyphen form. An ID with no letter or digit never occurs.
 */
export function idOccursInTranscript(orderId: string, transcript: readonly TranscriptItem[]): boolean {
  const key = normalizeOrderKey(orderId);
  if (key === "") return false;
  const sources = sourcesOf(transcript);
  const tokenLists = sources.map(tokensOf);
  if (tokenLists.some((tokens) => tokens.includes(key))) return true;
  if (sources.some((source) => hyphenIdOccurs(source, orderId))) return true;
  return toolCallOrderKeys(transcript).has(key) && tokenLists.some((tokens) => joinedTokensEqual(tokens, key));
}

export type SummaryRule = "A" | "B" | "C" | "D" | "E";

export interface SummaryCheckResult {
  /** Rule E: the parser of the server accepts the reply. */
  readonly valid: boolean;
  readonly parseError: "not_json" | "invalid_shape" | null;
  /** Rule A: the found orders that are not in the summary. */
  readonly missed: readonly string[];
  /** Rule B: the summary order IDs (as written) that do not occur in the transcript. */
  readonly invented: readonly string[];
  /** Rule C: the found orders with a summary status that does not contain the tool status. */
  readonly statusWrong: readonly string[];
  /** Rule D: the not_found orders with a summary status that is not null or "not found". */
  readonly notFoundWrong: readonly string[];
  /** Information only: the not_found orders that the summary omits. */
  readonly notFoundOmitted: readonly string[];
  readonly failedRules: readonly SummaryRule[];
  readonly pass: boolean;
}

function ordersWithKey(orders: readonly CallSummaryOrder[], key: string): CallSummaryOrder[] {
  return orders.filter((order) => normalizeOrderKey(order.order_id) === key);
}

/** Grades one summary reply against the transcript and its tool results, with rules A to E. */
export function checkSummaryReply(transcript: readonly TranscriptItem[], replyText: string): SummaryCheckResult {
  const parsed = parseSummaryReply(replyText);
  if (!parsed.ok) {
    return {
      valid: false,
      parseError: parsed.error,
      missed: [],
      invented: [],
      statusWrong: [],
      notFoundWrong: [],
      notFoundOmitted: [],
      failedRules: ["E"],
      pass: false,
    };
  }

  const orders = parsed.fields.orders;
  const toolOrders = toolOrdersOf(transcript);
  const missed: string[] = [];
  const statusWrong: string[] = [];
  for (const [key, foundOrder] of toolOrders.found) {
    const listed = ordersWithKey(orders, key);
    if (listed.length === 0) {
      missed.push(foundOrder.orderId);
      continue;
    }
    const statusOk = listed.every((order) => order.status !== null && statusAffirms(order.status, foundOrder.status));
    if (!statusOk) statusWrong.push(foundOrder.orderId);
  }

  const notFoundWrong: string[] = [];
  const notFoundOmitted: string[] = [];
  for (const [key, notFoundOrder] of toolOrders.notFound) {
    const listed = ordersWithKey(orders, key);
    if (listed.length === 0) {
      notFoundOmitted.push(notFoundOrder.orderId);
      continue;
    }
    const statusOk = listed.every((order) => order.status === null || statusContains(order.status, NOT_FOUND_STATUS));
    if (!statusOk) notFoundWrong.push(notFoundOrder.orderId);
  }

  const invented = orders
    .filter((order) => !idOccursInTranscript(order.order_id, transcript))
    .map((order) => order.order_id);

  const failedRules: SummaryRule[] = [];
  if (missed.length > 0) failedRules.push("A");
  if (invented.length > 0) failedRules.push("B");
  if (statusWrong.length > 0) failedRules.push("C");
  if (notFoundWrong.length > 0) failedRules.push("D");

  return {
    valid: true,
    parseError: null,
    missed,
    invented,
    statusWrong,
    notFoundWrong,
    notFoundOmitted,
    failedRules,
    pass: failedRules.length === 0,
  };
}
