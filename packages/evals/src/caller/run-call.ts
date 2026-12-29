import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import { type RunScenarioOptions, runSession, type SessionTurnRun } from "../runner/run-scenario.js";
import type { ScenarioTools } from "../scenario.js";
import type { ToolCallRecord, ToolResultRecord } from "../turn-result.js";
import { callerTurn, type CallerTurnOutcome } from "./caller-turn.js";
import type { Persona } from "./persona.js";
import type { CallerHeardTurn } from "./prompt.js";

/** One turn of a simulated call. */
export interface CallerCallTurn {
  /** The utterance of the caller model. */
  readonly user: string;
  /** The raw text of the agent LLM in this turn (the input of the grader). */
  readonly reply: string;
  /** The text that the agent spoke, after the runtime removed markdown. The caller hears this text. */
  readonly agentText: string;
  readonly toolCalls: readonly ToolCallRecord[];
  readonly toolResults: readonly ToolResultRecord[];
  readonly problems: readonly string[];
}

/**
 * Why a simulated call ended.
 * - `caller_done`: the caller said that it is done.
 * - `turn_maximum`: `persona.maxTurns` turns ran with no problem.
 * - `caller_problem`: the caller output was not valid, or the caller request gave an error.
 * - `session_problem`: the session did not start, ended before the next turn, or a turn had a problem.
 */
export type CallerCallEnd = "caller_done" | "turn_maximum" | "caller_problem" | "session_problem";

/** The result of one simulated call. It is assignable to `GradedCall` of `./grade-call.ts`. */
export interface CallerCallRun {
  readonly personaId: string;
  readonly turns: readonly CallerCallTurn[];
  readonly end: CallerCallEnd;
  /** One line for each problem. `[]` only if the end is `caller_done` or `turn_maximum`. */
  readonly problems: readonly string[];
}

export interface RunCallerCallOptions extends RunScenarioOptions {
  /** The adapter of the caller model. Its model must not be the primary model under test. */
  readonly callerAdapter: LlmAdapter;
  /** Each caller request gets this signal. An abort stops the caller request, and the call ends. */
  readonly signal?: AbortSignal;
  /** The optional tools of the session. Default: both tools off. */
  readonly tools?: ScenarioTools;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function heardTurns(turns: readonly SessionTurnRun[]): readonly CallerHeardTurn[] {
  return turns.map((turn) => ({ caller: turn.user, agent: turn.agentText }));
}

function callTurn(turn: SessionTurnRun): CallerCallTurn {
  return {
    user: turn.user,
    reply: turn.result.reply,
    agentText: turn.agentText,
    toolCalls: turn.result.toolCalls,
    toolResults: turn.toolResults,
    problems: turn.problems,
  };
}

/**
 * Runs one simulated call through the real `SessionRuntime` at text level (`runSession`). Before
 * each turn, the caller model writes the user text from the persona and the earlier turns. The
 * caller hears the text that the agent spoke (`agentText`).
 *
 * The call stops when the caller says that it is done, after `persona.maxTurns` turns, after a caller
 * output that is not valid or a caller request with an error (the agent gets no more requests), or
 * after a turn with a problem (the caller gets no more requests).
 *
 * Virtual time does not move while the caller model writes a turn, so a slow caller does not start
 * the silence timer of the session.
 */
export async function runCallerCall(persona: Persona, options: RunCallerCallOptions): Promise<CallerCallRun> {
  const { callerAdapter, signal, tools, ...sessionOptions } = options;
  // The callback of the session changes this state. An object keeps TypeScript from a narrow type.
  const caller: { done: boolean; problem: string | null } = { done: false, problem: null };

  const session = await runSession(
    {
      id: persona.id,
      ...(persona.timezone !== undefined ? { timezone: persona.timezone } : {}),
      ...(persona.now !== undefined ? { now: persona.now } : {}),
      orders: persona.orders,
      ...(tools !== undefined ? { tools } : {}),
      maxTurns: persona.maxTurns,
      nextUserText: async (turnIndex, earlier) => {
        if (earlier.some((turn) => turn.problems.length > 0)) {
          return null;
        }
        const requestNumber = turnIndex + 1;
        let outcome: CallerTurnOutcome;
        try {
          outcome = await callerTurn(callerAdapter, persona, heardTurns(earlier), signal);
        } catch (err) {
          caller.problem = `Caller request ${requestNumber} gave an error: ${errorText(err)}`;
          return null;
        }
        switch (outcome.kind) {
          case "say":
            return outcome.text;
          case "done":
            caller.done = true;
            return null;
          case "bad_output":
            caller.problem = `Caller request ${requestNumber} gave an output that is not valid: ${outcome.problem}`;
            return null;
        }
      },
    },
    sessionOptions,
  );

  const turns = session.turns.map(callTurn);
  const turnProblems = turns.flatMap((turn, index) => turn.problems.map((problem) => `Turn ${index + 1}: ${problem}`));
  const result = (end: CallerCallEnd, problems: readonly string[]): CallerCallRun => ({
    personaId: persona.id,
    turns,
    end,
    problems,
  });

  if (session.end === "session_not_started") {
    return result("session_problem", ["The session did not start."]);
  }
  if (turnProblems.length > 0) {
    return result("session_problem", turnProblems);
  }
  if (caller.problem !== null) {
    return result("caller_problem", [caller.problem]);
  }
  if (session.end === "session_ended") {
    return result("session_problem", [`The session ended before turn ${turns.length + 1}.`]);
  }
  if (caller.done) {
    return result("caller_done", []);
  }
  return result("turn_maximum", []);
}
