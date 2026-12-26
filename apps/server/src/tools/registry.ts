import { z } from "zod";
import type { Tool, ToolContext, ToolDefinition } from "../adapters/types.js";
import {
  CANCEL_ORDER_DEFINITION,
  CANCEL_ORDER_TOOL_NAME,
  CancelOrderArgsSchema,
  cancelOrderConfirmationRequired,
  createCancelOrderTool,
  type CancelOrderArgs,
} from "./cancel-order.js";
import {
  checkSpokenConfirmation,
  confirmationOrderId,
  type ConfirmingToolExecutor,
  type TurnConfirmationInputs,
} from "./confirmation.js";
import {
  OrderStatusArgsSchema,
  SEEDED_ORDERS,
  createOrderStatusTool,
  type SeededOrderRecord,
} from "./order-status.js";
import type { HelpRetriever } from "./help/retriever.js";
import {
  SEARCH_HELP_DEFINITION,
  SEARCH_HELP_TOOL_NAME,
  SearchHelpArgsSchema,
  createSearchHelpTool,
} from "./search-help.js";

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

/** The tool schema version of the definition list with the help search. */
export const TOOL_SCHEMA_VERSION_HELP = "tools-v4+help-v1" as const;

/** The order tool of tools-v4, then `search_help`. Used only when a help retriever is given. */
export const TOOLS_V4_HELP_DEFINITIONS: readonly ToolDefinition[] = [
  TOOLS_V4_DEFINITIONS[0]!,
  SEARCH_HELP_DEFINITION,
];

/** The tool schema versions of the definition lists with the action tool `cancel_order`. */
export const TOOL_SCHEMA_VERSION_ACTION = "tools-v4+action-v1" as const;
export const TOOL_SCHEMA_VERSION_HELP_ACTION = "tools-v4+help-v1+action-v1" as const;

/** The order tool of tools-v4, then `cancel_order`. Used only when the action tool is on. */
export const TOOLS_V4_ACTION_DEFINITIONS: readonly ToolDefinition[] = [
  TOOLS_V4_DEFINITIONS[0]!,
  CANCEL_ORDER_DEFINITION,
];

/** The order tool of tools-v4, then `search_help`, then `cancel_order`. */
export const TOOLS_V4_HELP_ACTION_DEFINITIONS: readonly ToolDefinition[] = [
  TOOLS_V4_DEFINITIONS[0]!,
  SEARCH_HELP_DEFINITION,
  CANCEL_ORDER_DEFINITION,
];

/** Gives one of the 4 constant definition lists. Both options off: TOOLS_V4_DEFINITIONS, as on main. */
export function toolDefinitionsFor(options: {
  readonly helpSearch: boolean;
  readonly actionTool: boolean;
}): readonly ToolDefinition[] {
  if (options.actionTool) {
    return options.helpSearch ? TOOLS_V4_HELP_ACTION_DEFINITIONS : TOOLS_V4_ACTION_DEFINITIONS;
  }
  return options.helpSearch ? TOOLS_V4_HELP_DEFINITIONS : TOOLS_V4_DEFINITIONS;
}

/** Gives the tool schema version label of a definition list. */
export function toolSchemaVersionOf(
  definitions: readonly ToolDefinition[],
): string {
  const help = definitions.some((d) => d.name === SEARCH_HELP_TOOL_NAME) ? "+help-v1" : "";
  const action = definitions.some((d) => d.name === CANCEL_ORDER_TOOL_NAME) ? "+action-v1" : "";
  return `${TOOL_SCHEMA_VERSION}${help}${action}`;
}

/** The confirmation inputs of a plain `execute` call: no question and no yes, so the guard refuses. */
const NO_CONFIRMATION: TurnConfirmationInputs = { previousAgentReply: null, userText: "" };

interface RegisteredTool {
  readonly tool: Tool<unknown>;
  readonly schema: z.ZodType<unknown>;
}

export interface AppToolExecutorOptions {
  /** Orders for `get_order_status`, keyed by order ID. Defaults to the 3 seeded orders. */
  readonly orders?: Readonly<Record<string, SeededOrderRecord>>;
  /**
   * The retriever of `search_help`. Not given: the definitions are TOOLS_V4_DEFINITIONS
   * and `search_help` is an unknown tool. Given: the definitions are TOOLS_V4_HELP_DEFINITIONS.
   */
  readonly helpRetriever?: HelpRetriever;
  /**
   * true: the executor has `cancel_order`, and the definitions include CANCEL_ORDER_DEFINITION.
   * The executor uses its own copy of the orders, so a cancel changes only the data of this executor.
   * Not true: as on main, and `cancel_order` is an unknown tool.
   */
  readonly actionTool?: boolean;
}

/**
 * Real tools-v4 executor backing `get_order_status`, `search_help` when a help retriever is given,
 * and `cancel_order` when the action tool is on. The guard runs before `cancel_order`.
 */
export class AppToolExecutor implements ConfirmingToolExecutor {
  readonly definitions: readonly ToolDefinition[];
  readonly #tools = new Map<string, RegisteredTool>();
  readonly #confirming = new Set<string>();

  constructor(options: AppToolExecutorOptions = {}) {
    const actionTool = options.actionTool === true;
    // With the action tool, the executor has its own copy (with no prototype), so SEEDED_ORDERS
    // and options.orders do not change.
    const ownOrders: Record<string, SeededOrderRecord> | undefined = actionTool
      ? Object.assign(Object.create(null) as Record<string, SeededOrderRecord>, options.orders ?? SEEDED_ORDERS)
      : undefined;
    const orderStatusTool = createOrderStatusTool(ownOrders ?? options.orders);

    this.#tools.set(orderStatusTool.name, {
      tool: orderStatusTool as Tool<unknown>,
      schema: OrderStatusArgsSchema as z.ZodType<unknown>,
    });

    if (options.helpRetriever !== undefined) {
      const searchHelpTool = createSearchHelpTool(options.helpRetriever);
      this.#tools.set(searchHelpTool.name, {
        tool: searchHelpTool as Tool<unknown>,
        schema: SearchHelpArgsSchema as z.ZodType<unknown>,
      });
    }

    if (ownOrders !== undefined) {
      const cancelOrderTool = createCancelOrderTool(ownOrders);
      this.#tools.set(cancelOrderTool.name, {
        tool: cancelOrderTool as Tool<unknown>,
        schema: CancelOrderArgsSchema as z.ZodType<unknown>,
      });
      this.#confirming.add(cancelOrderTool.name);
    }

    this.definitions = toolDefinitionsFor({
      helpSearch: options.helpRetriever !== undefined,
      actionTool,
    });
  }

  /** true only for `cancel_order` when the action tool is on. */
  requiresConfirmation(name: string): boolean {
    return this.#confirming.has(name);
  }

  /**
   * As on main. A tool that needs a confirmation gets the inputs of no question and no yes,
   * so the guard refuses it: a caller that gives no confirmation inputs cannot cancel.
   */
  async execute(
    name: string,
    argumentsJson: string,
    ctx: ToolContext,
  ): Promise<unknown> {
    return await this.executeWithConfirmation(name, argumentsJson, ctx, NO_CONFIRMATION);
  }

  /**
   * Does the checks of main (abort, unknown tool, JSON, schema). For a tool that needs a confirmation,
   * the guard then runs. If the guard refuses, the tool does not run and the result asks for the confirmation.
   */
  async executeWithConfirmation(
    name: string,
    argumentsJson: string,
    ctx: ToolContext,
    turn: TurnConfirmationInputs,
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

    if (this.#confirming.has(name)) {
      const orderId = (parsed.data as CancelOrderArgs).order_id;
      const decision = checkSpokenConfirmation({
        orderId,
        previousAgentReply: turn.previousAgentReply,
        userText: turn.userText,
      });
      if (!decision.allowed) {
        return cancelOrderConfirmationRequired(confirmationOrderId(orderId), decision.reason);
      }
    }

    return await entry.tool.run(parsed.data, ctx);
  }
}
