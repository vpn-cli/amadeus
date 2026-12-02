import { z } from "zod";
import type { Tool, ToolContext } from "../adapters/types.js";

export const CurrentTimeArgsSchema = z.object({}).strict();
export type CurrentTimeArgs = z.infer<typeof CurrentTimeArgsSchema>;

export interface CurrentTimeResult {
  readonly timezone: string;
  readonly iso: string;
  readonly formatted_time: string;
  readonly formatted_date: string;
}

function resolveValidTimeZone(requested: string): string {
  const candidate = requested.trim() || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: candidate });
    return candidate;
  } catch {
    return "UTC";
  }
}

/**
 * Creates the `get_current_time` tool (`tools-v3`: strict empty `{}` arguments).
 */
export function createCurrentTimeTool(
  wallNow: () => number = () => Date.now(),
): Tool<CurrentTimeArgs> {
  return {
    name: "get_current_time",
    description: "Call whenever the user asks for the current time or date.",
    argsSchema: CurrentTimeArgsSchema,
    async run(_args: CurrentTimeArgs, ctx: ToolContext): Promise<CurrentTimeResult> {
      if (ctx.signal.aborted) {
        throw new Error("get_current_time aborted");
      }
      const date = new Date(wallNow());
      const timezone = resolveValidTimeZone(ctx.timezone);
      const formattedTime = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      }).format(date);
      const formattedDate = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        weekday: "long",
        year: "numeric",
        month: "long",
        day: "numeric",
      }).format(date);

      return {
        timezone,
        iso: date.toISOString(),
        formatted_time: formattedTime,
        formatted_date: formattedDate,
      };
    },
  };
}
