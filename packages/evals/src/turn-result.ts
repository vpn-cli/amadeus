/** One tool call of a turn. `args` is the parsed arguments object of the call. */
export interface ToolCallRecord {
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
}

/** The result of one agent turn, as the graders see it. */
export interface TurnResult {
  /** All the text that the agent said in this turn. This includes text before a tool call. */
  readonly reply: string;
  /** All tool calls of the turn, in sequence. */
  readonly toolCalls: readonly ToolCallRecord[];
}
