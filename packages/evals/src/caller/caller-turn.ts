import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import type { Persona } from "./persona.js";
import { buildCallerMessages, type CallerHeardTurn, parseCallerOutput } from "./prompt.js";

/**
 * The result of one caller request.
 * - `say`: the caller speaks the text in the next turn.
 * - `done`: the caller is done. The call ends.
 * - `bad_output`: the stream is complete, but its output is not in the strict format. The call
 *   that gets it has a problem, and it is not graded.
 */
export type CallerTurnOutcome =
  | { readonly kind: "say"; readonly text: string }
  | { readonly kind: "done" }
  | { readonly kind: "bad_output"; readonly problem: string };

/**
 * Sends one caller request with the caller messages and no tools, and reads the stream to its end.
 * The result is `say` or `done` only if the stream has a `done` event with the finish reason
 * "stop", has no tool call, and the joined token text is the strict output format
 * (`parseCallerOutput`). An error of the stream goes to the caller of this function (for example
 * `ReplayMissError`).
 *
 * The stream gets the signal of an own AbortController. An abort of `signal` aborts it, and the
 * function aborts it when the request ends, so an adapter that still holds the signal stops its work.
 */
export async function callerTurn(
  adapter: LlmAdapter,
  persona: Persona,
  turns: readonly CallerHeardTurn[],
  signal?: AbortSignal,
): Promise<CallerTurnOutcome> {
  const controller = new AbortController();
  const abortRequest = (): void => {
    controller.abort(signal?.reason);
  };
  if (signal?.aborted === true) {
    abortRequest();
  } else {
    signal?.addEventListener("abort", abortRequest, { once: true });
  }

  let text = "";
  let toolCalls = 0;
  let finishReason: string | null = null;
  try {
    const stream = adapter.stream(buildCallerMessages(persona, turns), [], controller.signal);
    for await (const event of stream) {
      if (event.type === "token") {
        text += event.text;
      } else if (event.type === "tool_call") {
        toolCalls += 1;
      } else if (finishReason === null) {
        finishReason = event.finishReason;
      }
    }
  } finally {
    signal?.removeEventListener("abort", abortRequest);
    controller.abort();
  }

  if (finishReason === null) {
    return { kind: "bad_output", problem: "The caller stream has no done event." };
  }
  if (finishReason !== "stop") {
    return { kind: "bad_output", problem: `The caller stream ended with the finish reason ${finishReason}, not stop.` };
  }
  if (toolCalls > 0) {
    return { kind: "bad_output", problem: `The caller output has ${toolCalls} tool ${toolCalls === 1 ? "call" : "calls"}.` };
  }
  const parsed = parseCallerOutput(text);
  if (!parsed.ok) {
    return { kind: "bad_output", problem: parsed.problem };
  }
  return parsed.done ? { kind: "done" } : { kind: "say", text: parsed.say };
}
