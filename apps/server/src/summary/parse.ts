import type { CallSummaryFields, CallSummaryOrder } from "./types.js";

/**
 * The strict parser of the summary reply. Pure code: it never throws. A reply that
 * does not have the exact format gives an error, and the caller stores no summary.
 */

export const SUMMARY_MAX_INTENT_CHARS = 300;
export const SUMMARY_MAX_RESULT_CHARS = 600;
export const SUMMARY_MAX_FOLLOW_UP_CHARS = 600;
export const SUMMARY_MAX_ORDERS = 20;
export const SUMMARY_MAX_ORDER_ID_CHARS = 64;
export const SUMMARY_MAX_ORDER_STATUS_CHARS = 120;

export type ParseSummaryResult =
  | { readonly ok: true; readonly fields: CallSummaryFields }
  | { readonly ok: false; readonly error: "not_json" | "invalid_shape" };

const FENCE = "```";
const REPLY_KEYS = ["intent", "orders", "result", "follow_up"] as const;
const ORDER_KEYS = ["order_id", "status"] as const;

const NOT_JSON: ParseSummaryResult = { ok: false, error: "not_json" };
const INVALID_SHAPE: ParseSummaryResult = { ok: false, error: "invalid_shape" };

/**
 * Returns the JSON text of the reply: the trimmed text, or the trimmed content of one
 * code fence. Returns null for a fence with a different form.
 */
function jsonText(trimmed: string): string | null {
  if (!trimmed.startsWith(FENCE)) return trimmed;
  const lines = trimmed.split(/\r?\n/);
  if (lines.length < 2) return null;
  const first = (lines[0] ?? "").trim();
  const last = (lines[lines.length - 1] ?? "").trim();
  if ((first !== FENCE && first !== `${FENCE}json`) || last !== FENCE) return null;
  return lines.slice(1, -1).join("\n").trim();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/** A string with a trimmed length from min to max, as the trimmed string. Else undefined. */
function boundedString(value: unknown, min: number, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length >= min && trimmed.length <= max ? trimmed : undefined;
}

/**
 * null or a string with a trimmed length of max or less. An empty trimmed string
 * gives null. A different value gives undefined.
 */
function optionalString(value: unknown, max: number): string | null | undefined {
  if (value === null) return null;
  const trimmed = boundedString(value, 0, max);
  if (trimmed === undefined) return undefined;
  return trimmed === "" ? null : trimmed;
}

function parseOrder(value: unknown): CallSummaryOrder | undefined {
  if (!isPlainObject(value) || !hasExactKeys(value, ORDER_KEYS)) return undefined;
  const orderId = boundedString(value.order_id, 1, SUMMARY_MAX_ORDER_ID_CHARS);
  const status = optionalString(value.status, SUMMARY_MAX_ORDER_STATUS_CHARS);
  if (orderId === undefined || status === undefined) return undefined;
  return { order_id: orderId, status };
}

function parseOrders(value: unknown): CallSummaryOrder[] | undefined {
  if (!Array.isArray(value) || value.length > SUMMARY_MAX_ORDERS) return undefined;
  const orders: CallSummaryOrder[] = [];
  for (const entry of value as unknown[]) {
    const order = parseOrder(entry);
    if (order === undefined) return undefined;
    orders.push(order);
  }
  return orders;
}

/** Parses the reply text of the summary request. Never throws. */
export function parseSummaryReply(text: string): ParseSummaryResult {
  const json = jsonText(text.trim());
  if (json === null) return NOT_JSON;

  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return NOT_JSON;
  }

  if (!isPlainObject(value) || !hasExactKeys(value, REPLY_KEYS)) return INVALID_SHAPE;
  const intent = boundedString(value.intent, 1, SUMMARY_MAX_INTENT_CHARS);
  const orders = parseOrders(value.orders);
  const result = boundedString(value.result, 1, SUMMARY_MAX_RESULT_CHARS);
  const followUp = optionalString(value.follow_up, SUMMARY_MAX_FOLLOW_UP_CHARS);
  if (intent === undefined || orders === undefined || result === undefined || followUp === undefined) {
    return INVALID_SHAPE;
  }
  return { ok: true, fields: { intent, orders, result, follow_up: followUp } };
}
