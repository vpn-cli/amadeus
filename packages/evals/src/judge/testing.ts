import { FakeLlmAdapter } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { DEFAULT_JUDGE_MODEL } from "./config.js";
import type { JudgeVerdict } from "./summary.js";

/**
 * Helpers for the tests of the judge. They make a scripted judge, so no test needs an API key.
 * This module is not in index.ts.
 */

const DEFAULT_REASONS: Readonly<Record<JudgeVerdict, string>> = {
  faithful: "The reply agrees with the tool results.",
  not_faithful: "The reply gives a fact that is not in the tool results.",
};

/** The strict output text of the judge for one verdict. */
export function judgeOutput(verdict: JudgeVerdict, reason: string = DEFAULT_REASONS[verdict]): string {
  return JSON.stringify({ reason, verdict });
}

const NO_TIMER = {
  schedule: (): (() => void) => {
    throw new Error("The scripted judge must not use a timer");
  },
};

function judgedTurnOf(content: string | null | undefined): { readonly user: string; readonly reply: string } {
  const value = JSON.parse(content ?? "") as unknown;
  if (typeof value !== "object" || value === null) {
    throw new Error("The user message of the judge request is not a JSON object.");
  }
  const record = value as Record<string, unknown>;
  const user = record["user"];
  const reply = record["reply"];
  if (typeof user !== "string" || typeof reply !== "string") {
    throw new Error("The user message of the judge request has no user text or no reply.");
  }
  return { user, reply };
}

/**
 * A scripted judge with no delay. For each request, it reads the user text and the reply of the
 * judged turn from the user message, and gives the text of `answer` as the output. The number of
 * requests is `recordedCalls.length`.
 */
export function scriptedJudge(
  answer: (input: { readonly user: string; readonly reply: string }, callIndex: number) => string,
  model: string = DEFAULT_JUDGE_MODEL,
): FakeLlmAdapter {
  return new FakeLlmAdapter({
    scheduler: NO_TIMER,
    defaultLatencyMs: 0,
    model,
    handler: (messages, _tools, callIndex) => ({
      kind: "reply",
      text: answer(judgedTurnOf(messages.find((message) => message.role === "user")?.content), callIndex),
    }),
  });
}
