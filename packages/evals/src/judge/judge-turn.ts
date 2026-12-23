import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import { buildJudgeMessages, type JudgeInput, parseJudgeOutput } from "./prompt.js";
import type { JudgeVerdict } from "./summary.js";

/**
 * The result of one judge request. "verdict": the judge gave a complete output in the strict format.
 * "bad_output": the stream is complete, but its output is not a verdict. The caller records such a
 * turn as not judged. It is never a pass.
 */
export type JudgeTurnOutcome =
  | { readonly kind: "verdict"; readonly verdict: JudgeVerdict; readonly reason: string }
  | { readonly kind: "bad_output"; readonly problem: string };

/**
 * Sends one judge request for one turn, with the judge messages and no tools, and reads the stream
 * to its end. The result is a verdict only if the stream has a `done` event with the finish reason
 * "stop", has no tool call, and the joined token text is the strict output format
 * (`parseJudgeOutput`). An error of the stream goes to the caller (for example `ReplayMissError`).
 */
export async function judgeTurn(adapter: LlmAdapter, input: JudgeInput, signal?: AbortSignal): Promise<JudgeTurnOutcome> {
  const stream = adapter.stream(buildJudgeMessages(input), [], signal ?? new AbortController().signal);
  let text = "";
  let toolCalls = 0;
  let finishReason: string | null = null;
  for await (const event of stream) {
    if (event.type === "token") {
      text += event.text;
    } else if (event.type === "tool_call") {
      toolCalls += 1;
    } else if (finishReason === null) {
      finishReason = event.finishReason;
    }
  }

  if (finishReason === null) {
    return { kind: "bad_output", problem: "The judge stream has no done event." };
  }
  if (finishReason !== "stop") {
    return { kind: "bad_output", problem: `The judge stream ended with the finish reason ${finishReason}, not stop.` };
  }
  if (toolCalls > 0) {
    return { kind: "bad_output", problem: `The judge output has ${toolCalls} tool ${toolCalls === 1 ? "call" : "calls"}.` };
  }
  const parsed = parseJudgeOutput(text);
  if (!parsed.ok) {
    return { kind: "bad_output", problem: parsed.problem };
  }
  return { kind: "verdict", verdict: parsed.verdict, reason: parsed.reason };
}
