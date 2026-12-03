import { z } from "zod";
import type {
  Tool,
  ToolContext,
  ToolDefinition,
  ToolExecutor,
} from "../adapters/types.js";
import {
  CurrentTimeArgsSchema,
  createCurrentTimeTool,
} from "./current-time.js";
import {
  OrderStatusArgsSchema,
  createOrderStatusTool,
} from "./order-status.js";

export const TOOL_SCHEMA_VERSION = "tools-v3" as const;

export const TOOLS_V3_DEFINITIONS: readonly ToolDefinition[] = [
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
  {
    name: "get_current_time",
    description: "Call whenever the user asks for the current time or date.",
    parametersJsonSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

interface RegisteredTool {
  readonly tool: Tool<unknown>;
  readonly schema: z.ZodType<unknown>;
}

/**
 * Real tools-v3 executor backing `get_order_status` and `get_current_time`.
 */
export class AppToolExecutor implements ToolExecutor {
  readonly definitions: readonly ToolDefinition[] = TOOLS_V3_DEFINITIONS;
  readonly #tools = new Map<string, RegisteredTool>();

  constructor(options: { readonly wallNow?: () => number } = {}) {
    const orderStatusTool = createOrderStatusTool();
    const currentTimeTool = createCurrentTimeTool(options.wallNow);

    this.#tools.set(orderStatusTool.name, {
      tool: orderStatusTool as Tool<unknown>,
      schema: OrderStatusArgsSchema as z.ZodType<unknown>,
    });
    this.#tools.set(currentTimeTool.name, {
      tool: currentTimeTool as Tool<unknown>,
      schema: CurrentTimeArgsSchema as z.ZodType<unknown>,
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
