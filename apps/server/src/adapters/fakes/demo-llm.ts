import { detectClosingTurn } from "../../pipeline/closing-turn.js";
import { extractOrderIdsFromUserText } from "../../pipeline/order-intent.js";
import type {
  AdapterScheduler,
  LlmAdapter,
  LlmMessage,
  LlmStreamEvent,
  ToolDefinition,
} from "../types.js";

/**
 * The rule LLM of the keyless demo. It is not a language model: a fixed rule
 * selects each reply from the user text and the tool results of the request.
 * It makes no network call and reads no environment variable.
 */

export const DEMO_LLM_NAME = "demo-llm";
export const DEMO_LLM_MODEL = "demo-rule-v1";
export const DEMO_REPLY_MAX_WORDS = 40;

const DEMO_TOOL_NAME = "get_order_status";
const DEFAULT_LATENCY_MS = 20;

export type DemoLlmDecision =
  | { readonly kind: "tool_call"; readonly orderId: string }
  | { readonly kind: "reply"; readonly text: string };

export interface DemoLlmAdapterOptions {
  readonly scheduler: AdapterScheduler;
  /** The wait before the first event. Default 20 ms. */
  readonly latencyMs?: number;
}

const ARRIVAL_RE = /\b(?:when|arrive|arrives|arrival|eta)\b/i;
const CARRIER_RE = /\b(?:carrier|courier)\b/i;
const GREETING_RE = /\b(?:hello|hi|hey)\b/i;

const CLOSING_REPLY = "You are welcome. Goodbye.";
const GREETING_REPLY =
  "Hello. I can check the status of an order. Please tell me the order number.";
const DEFAULT_REPLY = "I can check the status of an order. Please tell me the order number.";
const CANNOT_CHECK_REPLY = "I could not check the order. Please try again.";

type ToolRecord = Readonly<Record<string, unknown>>;

/** Gives the parsed object of a tool message, or null for each other content. */
function parseToolRecord(content: string | null): ToolRecord | null {
  if (content === null) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  return parsed as ToolRecord;
}

/** A field counts only if it is a string of 1 or more characters. */
function field(record: ToolRecord, name: string): string | null {
  const value = record[name];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function statusReply(content: string | null): string {
  const record = parseToolRecord(content);
  if (record === null) {
    return CANNOT_CHECK_REPLY;
  }
  const id = field(record, "order_id");
  if (id === null) {
    return CANNOT_CHECK_REPLY;
  }
  if (record.found === false) {
    return `Order ${id} was not found. Please say the order number again.`;
  }
  if (record.found !== true) {
    return CANNOT_CHECK_REPLY;
  }
  const status = field(record, "status");
  if (status === null) {
    return CANNOT_CHECK_REPLY;
  }
  const carrier = field(record, "carrier");
  const item = field(record, "item");
  const eta = field(record, "eta");
  const deliveredOn = field(record, "delivered_on");
  if (status === "in_transit" && carrier !== null && item !== null && eta !== null) {
    return `Order ${id} is in transit with ${carrier}. Your ${item} should arrive ${eta}.`;
  }
  if (status === "delivered" && carrier !== null && item !== null && deliveredOn !== null) {
    return `Order ${id} is delivered. ${carrier} delivered your ${item} ${deliveredOn}.`;
  }
  if (status === "processing" && item !== null && eta !== null) {
    return `Order ${id} is in processing. Your ${item} should arrive ${eta}.`;
  }
  return `Order ${id} has the status ${status.replace(/_/g, " ")}.`;
}

/** P: a found order with an order_id field. */
interface FoundOrder {
  readonly id: string;
  readonly record: ToolRecord;
}

function foundOrder(content: string | null): FoundOrder | null {
  const record = parseToolRecord(content);
  if (record === null || record.found !== true) {
    return null;
  }
  const id = field(record, "order_id");
  return id === null ? null : { id, record };
}

function arrivalReply(p: FoundOrder): string {
  const eta = field(p.record, "eta");
  if (eta !== null) {
    return `Order ${p.id} should arrive ${eta}.`;
  }
  const deliveredOn = field(p.record, "delivered_on");
  if (deliveredOn !== null) {
    return `Order ${p.id} arrived ${deliveredOn}.`;
  }
  return `I have no arrival time for order ${p.id}.`;
}

function carrierReply(p: FoundOrder): string {
  const carrier = field(p.record, "carrier");
  return carrier !== null
    ? `The carrier of order ${p.id} is ${carrier}.`
    : `I have no carrier for order ${p.id}.`;
}

/**
 * The rule of the demo LLM. A pure function: no I/O, no timer and no clock.
 * U is the last user text, T is the last tool message after U, and P is the
 * newest found order of a tool message before U. The first match wins.
 */
export function decideDemoLlm(messages: readonly LlmMessage[]): DemoLlmDecision {
  let userIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]!.role === "user") {
      userIndex = i;
      break;
    }
  }
  const u = userIndex >= 0 ? (messages[userIndex]!.content ?? "") : "";

  let t: LlmMessage | null = null;
  for (let i = messages.length - 1; i > userIndex; i -= 1) {
    if (messages[i]!.role === "tool") {
      t = messages[i]!;
      break;
    }
  }

  // Rule 1: the status reply of T.
  if (t !== null) {
    return { kind: "reply", text: statusReply(t.content) };
  }

  // Rule 2: an order ID in U.
  const ids = extractOrderIdsFromUserText(u);
  if (ids.length > 0) {
    return { kind: "tool_call", orderId: ids[0]! };
  }

  // Rule 3: a closing turn.
  if (detectClosingTurn(u)) {
    return { kind: "reply", text: CLOSING_REPLY };
  }

  let p: FoundOrder | null = null;
  for (let i = userIndex - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (message.role === "tool") {
      p = foundOrder(message.content);
      if (p !== null) {
        break;
      }
    }
  }

  // Rule 4: the arrival reply of P.
  if (p !== null && ARRIVAL_RE.test(u)) {
    return { kind: "reply", text: arrivalReply(p) };
  }

  // Rule 5: the carrier reply of P.
  if (p !== null && CARRIER_RE.test(u)) {
    return { kind: "reply", text: carrierReply(p) };
  }

  // Rule 6: a greeting.
  if (GREETING_RE.test(u)) {
    return { kind: "reply", text: GREETING_REPLY };
  }

  // Rule 7: else.
  return { kind: "reply", text: DEFAULT_REPLY };
}

/** Waits delayMs on the scheduler. Gives false at once if the signal is aborted. */
function waitWithAbort(
  scheduler: AdapterScheduler,
  delayMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) {
    return Promise.resolve(false);
  }
  if (delayMs <= 0) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      cancel();
      resolve(false);
    };
    const cancel = scheduler.schedule(delayMs, () => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    });
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * The LLM adapter of the keyless demo. It applies decideDemoLlm to each
 * request. A tool call gives no text before it, because the runtime plays
 * the ack clip in a tool turn.
 */
export class DemoLlmAdapter implements LlmAdapter {
  readonly name = DEMO_LLM_NAME;
  readonly model = DEMO_LLM_MODEL;
  readonly #scheduler: AdapterScheduler;
  readonly #latencyMs: number;
  #toolCallCount = 0;

  constructor(options: DemoLlmAdapterOptions) {
    this.#scheduler = options.scheduler;
    this.#latencyMs = options.latencyMs ?? DEFAULT_LATENCY_MS;
  }

  stream(
    messages: readonly LlmMessage[],
    _tools: readonly ToolDefinition[],
    signal: AbortSignal,
  ): AsyncIterable<LlmStreamEvent> {
    const decision = decideDemoLlm(messages);
    const scheduler = this.#scheduler;
    const latencyMs = this.#latencyMs;
    const nextCallId = (): string => {
      this.#toolCallCount += 1;
      return `demo-call-${this.#toolCallCount}`;
    };

    return {
      async *[Symbol.asyncIterator](): AsyncIterator<LlmStreamEvent> {
        const ok = await waitWithAbort(scheduler, latencyMs, signal);
        if (!ok) {
          yield { type: "done", finishReason: "abort" };
          return;
        }
        if (decision.kind === "tool_call") {
          yield {
            type: "tool_call",
            id: nextCallId(),
            name: DEMO_TOOL_NAME,
            argumentsJson: JSON.stringify({ order_id: decision.orderId }),
          };
          yield { type: "done", finishReason: "tool_calls" };
          return;
        }
        yield { type: "token", text: decision.text };
        yield { type: "done", finishReason: "stop" };
      },
    };
  }
}
