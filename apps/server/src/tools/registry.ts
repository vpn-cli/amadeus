import { z } from "zod";
import type { ToolContext, ToolDefinition } from "../adapters/types.js";
import {
  CANCEL_ORDER_DEFINITION,
  CANCEL_ORDER_DEFINITION_V2,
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
  SEARCH_HELP_DEFINITION_V2,
  SEARCH_HELP_TOOL_NAME,
  SearchHelpArgsSchema,
  createSearchHelpTool,
} from "./search-help.js";
import type { UserTextTool, UserTextToolExecutor } from "./user-text.js";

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

/**
 * G31: tools-v5 has the names, the order and the argument schemas of tools-v4, with shorter
 * descriptions. The prompt voice-v4 uses it. tools-v4 stays the default.
 */
export const TOOL_SCHEMA_VERSION_V5 = "tools-v5" as const;

/** The names of the tool definition versions that a call can select. */
export type ToolsVersionName = "tools-v4" | "tools-v5";

const GET_ORDER_STATUS_DEFINITION_V5: ToolDefinition = {
  name: "get_order_status",
  description: "Get the shipping status of an order by its ID.",
  parametersJsonSchema: {
    type: "object",
    properties: {
      order_id: {
        type: "string",
        description: "The order ID, e.g. '1042'.",
      },
    },
    required: ["order_id"],
    additionalProperties: false,
  },
};

export const TOOLS_V5_DEFINITIONS: readonly ToolDefinition[] = [GET_ORDER_STATUS_DEFINITION_V5];

export const TOOLS_V5_HELP_DEFINITIONS: readonly ToolDefinition[] = [
  GET_ORDER_STATUS_DEFINITION_V5,
  SEARCH_HELP_DEFINITION_V2,
];

export const TOOLS_V5_ACTION_DEFINITIONS: readonly ToolDefinition[] = [
  GET_ORDER_STATUS_DEFINITION_V5,
  CANCEL_ORDER_DEFINITION_V2,
];

export const TOOLS_V5_HELP_ACTION_DEFINITIONS: readonly ToolDefinition[] = [
  GET_ORDER_STATUS_DEFINITION_V5,
  SEARCH_HELP_DEFINITION_V2,
  CANCEL_ORDER_DEFINITION_V2,
];

/** The tools-v5 definitions, to find the version of a definition list. */
const TOOLS_V5_OBJECTS: ReadonlySet<ToolDefinition> = new Set(TOOLS_V5_HELP_ACTION_DEFINITIONS);

/**
 * Gives one of the 8 constant definition lists. Both options off and no version: TOOLS_V4_DEFINITIONS,
 * as on main. The default version is "tools-v4".
 */
export function toolDefinitionsFor(options: {
  readonly helpSearch: boolean;
  readonly actionTool: boolean;
  readonly version?: ToolsVersionName;
}): readonly ToolDefinition[] {
  if (options.version === TOOL_SCHEMA_VERSION_V5) {
    if (options.actionTool) {
      return options.helpSearch ? TOOLS_V5_HELP_ACTION_DEFINITIONS : TOOLS_V5_ACTION_DEFINITIONS;
    }
    return options.helpSearch ? TOOLS_V5_HELP_DEFINITIONS : TOOLS_V5_DEFINITIONS;
  }
  if (options.actionTool) {
    return options.helpSearch ? TOOLS_V4_HELP_ACTION_DEFINITIONS : TOOLS_V4_ACTION_DEFINITIONS;
  }
  return options.helpSearch ? TOOLS_V4_HELP_DEFINITIONS : TOOLS_V4_DEFINITIONS;
}

/**
 * Gives the tool schema version label of a definition list: "tools-v4" with "+help-v1" and "+action-v1",
 * or "tools-v5" with "+help-v2" and "+action-v2".
 */
export function toolSchemaVersionOf(
  definitions: readonly ToolDefinition[],
): string {
  const v5 = definitions.some((d) => TOOLS_V5_OBJECTS.has(d));
  const hasHelp = definitions.some((d) => d.name === SEARCH_HELP_TOOL_NAME);
  const hasAction = definitions.some((d) => d.name === CANCEL_ORDER_TOOL_NAME);
  if (v5) {
    return `${TOOL_SCHEMA_VERSION_V5}${hasHelp ? "+help-v2" : ""}${hasAction ? "+action-v2" : ""}`;
  }
  return `${TOOL_SCHEMA_VERSION}${hasHelp ? "+help-v1" : ""}${hasAction ? "+action-v1" : ""}`;
}

/** The confirmation inputs of a plain `execute` call: no question and no yes, so the guard refuses. */
const NO_CONFIRMATION: TurnConfirmationInputs = { previousAgentReply: null, userText: "" };

interface RegisteredTool {
  readonly tool: UserTextTool<unknown>;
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
  /** The version of the definition lists. Not given: "tools-v4", as on main. */
  readonly toolsVersion?: ToolsVersionName;
}

/**
 * Real tools-v4 executor backing `get_order_status`, `search_help` when a help retriever is given,
 * and `cancel_order` when the action tool is on. The guard runs before `cancel_order`.
 */
export class AppToolExecutor implements ConfirmingToolExecutor, UserTextToolExecutor {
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
      tool: orderStatusTool as UserTextTool<unknown>,
      schema: OrderStatusArgsSchema as z.ZodType<unknown>,
    });

    if (options.helpRetriever !== undefined) {
      const searchHelpTool = createSearchHelpTool(options.helpRetriever);
      this.#tools.set(searchHelpTool.name, {
        tool: searchHelpTool as UserTextTool<unknown>,
        schema: SearchHelpArgsSchema as z.ZodType<unknown>,
      });
    }

    if (ownOrders !== undefined) {
      const cancelOrderTool = createCancelOrderTool(ownOrders);
      this.#tools.set(cancelOrderTool.name, {
        tool: cancelOrderTool as UserTextTool<unknown>,
        schema: CancelOrderArgsSchema as z.ZodType<unknown>,
      });
      this.#confirming.add(cancelOrderTool.name);
    }

    this.definitions = toolDefinitionsFor({
      helpSearch: options.helpRetriever !== undefined,
      actionTool,
      ...(options.toolsVersion !== undefined ? { version: options.toolsVersion } : {}),
    });
  }

  /** true only for `cancel_order` when the action tool is on. */
  requiresConfirmation(name: string): boolean {
    return this.#confirming.has(name);
  }

  /** true only for `search_help` when a help retriever is given. */
  usesUserText(name: string): boolean {
    return name === SEARCH_HELP_TOOL_NAME && this.#tools.has(name);
  }

  /**
   * As `execute`, and the tool gets the final text of the user turn. The guard gets no question of the
   * agent, so it refuses a tool that needs a confirmation.
   */
  async executeWithUserText(
    name: string,
    argumentsJson: string,
    ctx: ToolContext,
    userText: string,
  ): Promise<unknown> {
    return await this.executeWithConfirmation(name, argumentsJson, ctx, {
      previousAgentReply: null,
      userText,
    });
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
        ...(turn.mayBeEcho !== undefined ? { mayBeEcho: turn.mayBeEcho } : {}),
      });
      if (!decision.allowed) {
        return cancelOrderConfirmationRequired(confirmationOrderId(orderId), decision.reason);
      }
    }

    return await entry.tool.run(parsed.data, ctx, turn.userText);
  }
}
