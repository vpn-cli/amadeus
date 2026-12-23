import { z } from "zod";
import type {
  Tool,
  ToolContext,
  ToolDefinition,
  ToolExecutor,
} from "../adapters/types.js";
import {
  OrderStatusArgsSchema,
  createOrderStatusTool,
  type SeededOrderRecord,
} from "./order-status.js";

export const TOOL_SCHEMA_VERSION = "tools-v4" as const;

export const TOOLS_V4_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: "get_order_status",
    description:
      "Look up the current shipping or fulfillment status of a customer order by its order ID.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        order_id: {
          type: "string",
          description: "The numeric or alphanumeric order identifier, e.g. '1042'.",
        },
      },
      required: ["order_id"],
      additionalProperties: false,
    },
  },
];

interface RegisteredTool {
  readonly tool: Tool<unknown>;
  readonly schema: z.ZodType<unknown>;
}

export interface AppToolExecutorOptions {
  /** Orders for `get_order_status`, keyed by order ID. Defaults to the 3 seeded orders. */
  readonly orders?: Readonly<Record<string, SeededOrderRecord>>;
}

/**
 * Real tools-v4 executor backing `get_order_status`.
 */
export class AppToolExecutor implements ToolExecutor {
  readonly definitions: readonly ToolDefinition[] = TOOLS_V4_DEFINITIONS;
  readonly #tools = new Map<string, RegisteredTool>();

  constructor(options: AppToolExecutorOptions = {}) {
    const orderStatusTool = createOrderStatusTool(options.orders);

    this.#tools.set(orderStatusTool.name, {
      tool: orderStatusTool as Tool<unknown>,
      schema: OrderStatusArgsSchema as z.ZodType<unknown>,
    });
  }

  async execute(
    name: string,
    argumentsJson: string,
    ctx: ToolContext,
  ): Promise<unknown> {
    if (ctx.signal.aborted) {
      throw new Error(`Tool ${name} aborted`);
    }

    const entry = this.#tools.get(name);
    if (!entry) {
      throw new Error(`Unknown tool: ${name}`);
    }

    let rawArgs: unknown;
    try {
      rawArgs = argumentsJson.trim() === "" ? {} : JSON.parse(argumentsJson);
    } catch (err) {
      throw new Error(
        `Invalid JSON arguments for ${name}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    const parsed = entry.schema.safeParse(rawArgs);
    if (!parsed.success) {
      throw new Error(`Invalid arguments for ${name}: ${parsed.error.message}`);
    }

    return await entry.tool.run(parsed.data, ctx);
  }
}
