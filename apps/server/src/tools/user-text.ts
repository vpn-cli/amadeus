import type { Tool, ToolContext, ToolExecutor } from "../adapters/types.js";

/**
 * The final text of the user turn for a tool that uses it. The runtime gives the text through these
 * 2 interfaces, so `ToolContext`, `Tool` and `ToolExecutor` do not change.
 */

/** A tool that can use the final text of the user turn. Not given, or empty: there is no text. */
export interface UserTextTool<TArgs> extends Tool<TArgs> {
  run(args: TArgs, ctx: ToolContext, userText?: string): Promise<unknown>;
}

/** A tool executor that has tools that use the final text of the user turn. */
export interface UserTextToolExecutor extends ToolExecutor {
  usesUserText(name: string): boolean;
  executeWithUserText(
    name: string,
    argumentsJson: string,
    ctx: ToolContext,
    userText: string,
  ): Promise<unknown>;
}

/** true only if the executor has the 2 user text methods as functions. */
export function isUserTextToolExecutor(executor: ToolExecutor): executor is UserTextToolExecutor {
  const candidate = executor as Partial<UserTextToolExecutor>;
  return (
    typeof candidate.usesUserText === "function" && typeof candidate.executeWithUserText === "function"
  );
}
