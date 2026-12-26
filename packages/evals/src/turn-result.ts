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

/**
 * The result of one tool call of a turn, as the LLM got it. The faithfulness judge uses it as the
 * reference for the reply of the turn. It is not an input of the deterministic graders.
 */
export interface ToolResultRecord {
  readonly name: string;
  /** The parsed arguments object of the call. */
  readonly args: Readonly<Record<string, unknown>>;
  /** The JSON text that the runtime gave to the LLM as the tool message. */
  readonly resultJson: string;
  /** `false` if the tool gave an error or a timeout. */
  readonly ok: boolean;
}
