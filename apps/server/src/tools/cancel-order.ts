import { z } from "zod";
import type { Tool, ToolContext, ToolDefinition } from "../adapters/types.js";
import { confirmationOrderId, type SpokenConfirmationRefusal } from "./confirmation.js";
import type { SeededOrderRecord } from "./order-status.js";

/**
 * The `cancel_order` tool (run 20261225-0820-action, subtask S2). It cancels one order with the
 * status "processing" in the order map of one call. It does not run the guard: the executor runs
 * `checkSpokenConfirmation` before it calls the tool.
 *
 * No result has a key `id`, `*_id` or `*Id` other than `order_id`. Reason:
 * `extractKnownIdsFromToolResult` in `pipeline/spoken-form.ts` reads each such key as an order ID.
 */

export const CANCEL_ORDER_TOOL_NAME = "cancel_order" as const;

export const CancelOrderArgsSchema = z
  .object({
    order_id: z.string().trim().min(1),
  })
  .strict();
export type CancelOrderArgs = z.infer<typeof CancelOrderArgsSchema>;

/** The JSON tool definition of `cancel_order` for the LLM. The key sequence is part of the tool schema version. */
export const CANCEL_ORDER_DEFINITION: ToolDefinition = {
  name: "cancel_order",
  description:
    "Cancel one order by its order ID. Only an order with the status processing can be cancelled. Call it only after you said the order ID again and the user said yes.",
  parametersJsonSchema: {
    type: "object",
    properties: {
      order_id: {
        type: "string",
        description: "The order identifier that the user confirmed, e.g. '1042'.",
      },
    },
    required: ["order_id"],
    additionalProperties: false,
  },
};

/** tools-v5 (G31): the same name and argument schema as CANCEL_ORDER_DEFINITION, with shorter descriptions. */
export const CANCEL_ORDER_DEFINITION_V2: ToolDefinition = {
  name: "cancel_order",
  description:
    "Cancel a processing order by its ID. Call it only after you repeated the order ID and the user said yes.",
  parametersJsonSchema: {
    type: "object",
    properties: {
      order_id: {
        type: "string",
        description: "The confirmed order ID, e.g. '1042'.",
      },
    },
    required: ["order_id"],
    additionalProperties: false,
  },
};

export interface CancelOrderDoneResult {
  readonly cancelled: true;
  readonly order_id: string;
  readonly status: "cancelled";
  readonly item: string;
  readonly message: string;
}

export interface CancelOrderNotFoundResult {
  readonly cancelled: false;
  readonly order_id: string;
  readonly status: "not_found";
  readonly message: string;
}

export interface CancelOrderNotCancellableResult {
  readonly cancelled: false;
  readonly order_id: string;
  readonly status: "not_cancellable";
  readonly order_status: SeededOrderRecord["status"];
  readonly message: string;
}

export interface CancelOrderAlreadyCancelledResult {
  readonly cancelled: false;
  readonly order_id: string;
  readonly status: "already_cancelled";
  readonly message: string;
}

export interface CancelOrderConfirmationRequiredResult {
  readonly cancelled: false;
  readonly order_id: string;
  readonly status: "confirmation_required";
  readonly reason: SpokenConfirmationRefusal;
  readonly message: string;
}

export type CancelOrderResult =
  | CancelOrderDoneResult
  | CancelOrderNotFoundResult
  | CancelOrderNotCancellableResult
  | CancelOrderAlreadyCancelledResult
  | CancelOrderConfirmationRequiredResult;

/** The tool result when the guard refuses. The tool does not run, and the order data does not change. */
export function cancelOrderConfirmationRequired(
  orderId: string,
  reason: SpokenConfirmationRefusal,
): CancelOrderConfirmationRequiredResult {
  if (reason === "echo_in_answer") {
    // The word "yes" comes early in this question, so its echo is over before a quick answer.
    return {
      cancelled: false,
      order_id: orderId,
      status: "confirmation_required",
      reason,
      message: `Order ${orderId} is not cancelled yet, because you did not hear the answer of the user clearly. Do not say that the order stays. Say that you did not hear the answer clearly, then ask again in this form: "Say yes if you want to cancel order ${orderId}."`,
    };
  }
  const message =
    reason === "not_yes"
      ? `Order ${orderId} is not cancelled, because the user did not say yes. Tell the user that the order is not cancelled. If the user wants to cancel it, say the order ID ${orderId} again and ask the user to say yes.`
      : `Order ${orderId} is not cancelled. First say the order ID ${orderId} again and ask the user to say yes to cancel it. Call cancel_order again only after the user says yes.`;
  return { cancelled: false, order_id: orderId, status: "confirmation_required", reason, message };
}

/**
 * Creates the `cancel_order` tool for the order map of one call. A cancel replaces the record of the
 * order with a new record; the old record object does not change.
 */
export function createCancelOrderTool(
  orders: Record<string, SeededOrderRecord>,
): Tool<CancelOrderArgs> {
  return {
    name: CANCEL_ORDER_TOOL_NAME,
    description: CANCEL_ORDER_DEFINITION.description,
    argsSchema: CancelOrderArgsSchema,
    async run(args: CancelOrderArgs, ctx: ToolContext): Promise<CancelOrderResult> {
      if (ctx.signal.aborted) {
        throw new Error("cancel_order aborted");
      }
      const id = confirmationOrderId(args.order_id);
      if (!Object.hasOwn(orders, id)) {
        return { cancelled: false, order_id: id, status: "not_found", message: `Order ${id} was not found.` };
      }
      const record = orders[id]!;
      if (record.status === "processing") {
        orders[id] = {
          found: true,
          order_id: record.order_id,
          status: "cancelled",
          item: record.item,
          carrier: record.carrier,
        };
        return {
          cancelled: true,
          order_id: id,
          status: "cancelled",
          item: record.item,
          message: `Order ${id} is cancelled.`,
        };
      }
      if (record.status === "cancelled") {
        return {
          cancelled: false,
          order_id: id,
          status: "already_cancelled",
          message: `Order ${id} is already cancelled.`,
        };
      }
      return {
        cancelled: false,
        order_id: id,
        status: "not_cancellable",
        order_status: record.status,
        message: `Order ${id} cannot be cancelled, because its status is ${record.status}. Only an order with the status processing can be cancelled.`,
      };
    },
  };
}
