import { z } from "zod";
import {
  AdapterError,
  type AdapterScheduler,
  type ToolContext,
  type ToolDefinition,
  type ToolExecutor,
} from "../types.js";

const GetCurrentTimeArgsSchema = z.object({}).strict();
const GetOrderStatusArgsSchema = z
  .object({
    order_id: z.string().trim().min(1),
  })
  .strict();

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
          description: "The numeric or alphanumeric order identifier.",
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

export interface ScriptedToolBehavior {
  readonly result?: unknown;
  readonly latencyMs?: number;
  readonly error?: Error;
  readonly throwSync?: boolean;
}

export interface RecordedToolInvocation {
  readonly name: string;
  readonly argumentsJson: string;
  readonly timezone: string;
}

export interface FakeToolExecutorOptions {
  readonly scheduler: AdapterScheduler;
  readonly behaviors?: Readonly<Record<string, ScriptedToolBehavior>>;
  readonly defaultLatencyMs?: number;
}

/**
 * Scriptable fake ToolExecutor implementing tools-v3 with AbortSignal support.
 */
export class FakeToolExecutor implements ToolExecutor {
  readonly definitions = TOOLS_V3_DEFINITIONS;
  readonly #scheduler: AdapterScheduler;
  readonly #behaviors: Readonly<Record<string, ScriptedToolBehavior>>;
  readonly #defaultLatencyMs: number;
  readonly invocations: RecordedToolInvocation[] = [];

  constructor(options: FakeToolExecutorOptions) {
    this.#scheduler = options.scheduler;
    this.#behaviors = options.behaviors ?? {};
    this.#defaultLatencyMs = options.defaultLatencyMs ?? 10;
  }

  execute(
    name: string,
    argumentsJson: string,
    ctx: ToolContext,
  ): Promise<unknown> {
    this.invocations.push({
      name,
      argumentsJson,
      timezone: ctx.timezone,
    });

    const behavior = this.#behaviors[name];
    if (behavior?.throwSync && behavior.error) {
      throw behavior.error;
    }

    let parsedArgs: unknown;
    try {
      parsedArgs = JSON.parse(argumentsJson || "{}");
    } catch (err) {
      return Promise.reject(
        new AdapterError({
          stage: "tool",
          code: "invalid_tool_args",
          message: `Invalid JSON arguments for ${name}`,
          retryable: false,
          cause: err,
        }),
      );
    }

    if (name === "get_current_time") {
      const check = GetCurrentTimeArgsSchema.safeParse(parsedArgs);
      if (!check.success) {
        return Promise.reject(
          new AdapterError({
            stage: "tool",
            code: "invalid_tool_args",
            message: check.error.message,
            retryable: false,
          }),
        );
      }
    } else if (name === "get_order_status") {
      const check = GetOrderStatusArgsSchema.safeParse(parsedArgs);
      if (!check.success) {
        return Promise.reject(
          new AdapterError({
            stage: "tool",
            code: "invalid_tool_args",
            message: check.error.message,
            retryable: false,
          }),
        );
      }
    } else {
      return Promise.reject(
        new AdapterError({
          stage: "tool",
          code: "unknown_tool",
          message: `Unknown tool: ${name}`,
          retryable: false,
        }),
      );
    }

    const latencyMs = behavior?.latencyMs ?? this.#defaultLatencyMs;
    return new Promise<unknown>((resolve, reject) => {
      if (ctx.signal.aborted) {
        reject(
          new AdapterError({
            stage: "tool",
            code: "aborted",
            message: "Tool execution aborted",
            retryable: false,
          }),
        );
        return;
      }

      let settled = false;
      const onAbort = () => {
        if (settled) {
          return;
        }
        settled = true;
        cancel();
        reject(
          new AdapterError({
            stage: "tool",
            code: "aborted",
            message: "Tool execution aborted",
            retryable: false,
          }),
        );
      };

      const cancel = this.#scheduler.schedule(latencyMs, () => {
        if (settled) {
          return;
        }
        settled = true;
        ctx.signal.removeEventListener("abort", onAbort);
        if (behavior?.error) {
          reject(behavior.error);
          return;
        }
        if (behavior?.result !== undefined) {
          resolve(behavior.result);
          return;
        }
        if (name === "get_current_time") {
          resolve({
            timezone: ctx.timezone,
            time: "3:45 PM",
          });
          return;
        }
        const orderId = (parsedArgs as { order_id: string }).order_id;
        resolve({
          order_id: orderId,
          status: "shipped",
          eta: "tomorrow",
        });
      });

      ctx.signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}
