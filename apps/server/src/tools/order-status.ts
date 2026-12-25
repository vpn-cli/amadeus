import { z } from "zod";
import type { Tool, ToolContext } from "../adapters/types.js";

export const OrderStatusArgsSchema = z
  .object({
    order_id: z.string().trim().min(1),
  })
  .strict();
export type OrderStatusArgs = z.infer<typeof OrderStatusArgsSchema>;

export interface SeededOrderRecord {
  readonly found: true;
  readonly order_id: string;
  readonly status: "in_transit" | "delivered" | "processing" | "cancelled";
  readonly item: string;
  readonly carrier: string;
  readonly eta?: string;
  readonly delivered_on?: string;
}

export interface OrderNotFoundResult {
  readonly found: false;
  readonly order_id: string;
  readonly status: "not_found";
  readonly message: string;
}

export type OrderStatusResult = SeededOrderRecord | OrderNotFoundResult;

export const SEEDED_ORDERS: Readonly<Record<string, SeededOrderRecord>> = {
  "1042": {
    found: true,
    order_id: "1042",
    status: "in_transit",
    item: "Wireless Headphones",
    carrier: "BlueDart",
    eta: "tomorrow by 6 PM",
  },
  "1089": {
    found: true,
    order_id: "1089",
    status: "delivered",
    item: "USB-C Charger",
    carrier: "Delhivery",
    delivered_on: "yesterday afternoon",
  },
  "451289": {
    found: true,
    order_id: "451289",
    status: "processing",
    item: "Mechanical Keyboard",
    carrier: "BlueDart",
    eta: "Friday",
  },
};

const ORDER_ID_SEPARATOR_RE = /[\s\u002D\u2010-\u2015]/g;

/**
 * Pure G27 order ID normalizer. It removes the white space at the start and the end,
 * one `#` at the start, each white-space character, and each hyphen or dash
 * (U+002D and U+2010 to U+2015). Example: `451 289` gives `451289`.
 */
export function normalizeOrderId(raw: string): string {
  return raw.trim().replace(/^#/, "").replace(ORDER_ID_SEPARATOR_RE, "");
}

/**
 * Creates the `get_order_status` tool seeded with 3 orders (including "1042").
 * Unknown order IDs return a structured not-found result (never STAGE_ERROR, I13).
 */
export function createOrderStatusTool(
  orders: Readonly<Record<string, SeededOrderRecord>> = SEEDED_ORDERS,
): Tool<OrderStatusArgs> {
  return {
    name: "get_order_status",
    description:
      "Look up the current shipping or fulfillment status of a customer order by its order ID.",
    argsSchema: OrderStatusArgsSchema,
    async run(args: OrderStatusArgs, ctx: ToolContext): Promise<OrderStatusResult> {
      if (ctx.signal.aborted) {
        throw new Error("get_order_status aborted");
      }
      const cleanId = args.order_id.replace(/^#/, "").trim();
      const record = orders[cleanId];
      if (record) {
        return record;
      }
      // G27: if the ID of today finds no order, look up the normalized ID.
      const normalizedId = normalizeOrderId(args.order_id);
      const normalizedRecord = orders[normalizedId];
      if (normalizedRecord) {
        return normalizedRecord;
      }
      const notFoundId = normalizedId.length > 0 ? normalizedId : cleanId;
      return {
        found: false,
        order_id: notFoundId,
        status: "not_found",
        message: `Order ${notFoundId} was not found.`,
      };
    },
  };
}
