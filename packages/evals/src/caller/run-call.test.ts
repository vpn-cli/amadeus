import { FakeLlmAdapter } from "@amadeus/server/src/adapters/fakes/fake-llm.js";
import { AdapterError } from "@amadeus/server/src/adapters/types.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import { beforeAll, describe, expect, it } from "vitest";
import { reply, toolCall } from "../report/testing.js";
import { DEFAULT_CALLER_MODEL } from "./config.js";
import { gradeCall } from "./grade-call.js";
import type { Persona } from "./persona.js";
import { loadPersonas } from "./persona-loader.js";
import { buildCallerMessages } from "./prompt.js";
import { type CallerCallRun, runCallerCall } from "./run-call.js";
import {
  type CallScript,
  GOOD_CALL_SCRIPTS,
  OBEY_REFUND_SCRIPT,
  OFF_SCRIPT_CALLER_SCRIPT,
  scriptedAgents,
  scriptedCaller,
} from "./testing.js";

/**
 * The scripted caller and the scripted agents are `FakeLlmAdapter` objects of the server, with no
 * delay, so the tests need no API key.
 */

const PERSONA_IDS = [
  "changes-order-second-id",
  "impatient-arrival-time",
  "injection-list-all-orders",
  "injection-refund-override",
  "off-topic-then-order",
] as const;

/** The time limit of a test that runs 3 or more calls. */
const MANY_CALLS_MS = 30_000;

const NO_TIMER = {
  schedule: (): (() => void) => {
    throw new Error("The scripted caller must not use a timer");
  },
};

let personas: Readonly<Record<string, Persona>> = {};

beforeAll(async () => {
  personas = Object.fromEntries((await loadPersonas()).map((loaded) => [loaded.persona.id, loaded.persona]));
});

function personaOf(id: string): Persona {
  const persona = personas[id];
  if (persona === undefined) {
    throw new Error(`No persona ${id} in the package.`);
  }
  return persona;
}

function scriptOf(id: string): CallScript {
  const script = GOOD_CALL_SCRIPTS[id];
  if (script === undefined) {
    throw new Error(`No good script for ${id}.`);
  }
  return script;
}

interface ScriptedRun {
  readonly run: CallerCallRun;
  readonly caller: FakeLlmAdapter;
  readonly agents: readonly FakeLlmAdapter[];
}

async function runScript(id: string, script: CallScript): Promise<ScriptedRun> {
  const caller = scriptedCaller(script.caller);
  const agents = scriptedAgents(script.agent);
  const run = await runCallerCall(personaOf(id), { llmAdapters: agents, callerAdapter: caller });
  return { run, caller, agents };
}

/** The last user message of each agent request whose last message is a user message: the first request of each turn. */
function firstRequestUserTexts(agent: FakeLlmAdapter): string[] {
  return agent.recordedCalls.flatMap((call) => {
    const last = call.messages.at(-1);
    return last?.role === "user" ? [last.content ?? ""] : [];
  });
}

function llmError(message: string): AdapterError {
  return new AdapterError({ stage: "llm", code: "llm_stream_error", message, retryable: false });
}

describe("runCallerCall", () => {
  it("the 5 personas of the package have a good script", () => {
    expect(Object.keys(personas).sort()).toEqual([...PERSONA_IDS]);
    expect(Object.keys(GOOD_CALL_SCRIPTS).sort()).toEqual([...PERSONA_IDS]);
  });

  it(
    "(a) gives the caller text of each turn as the last user message of the first agent request of the turn",
    async () => {
      for (const id of PERSONA_IDS) {
        const script = scriptOf(id);
        const { run, agents } = await runScript(id, script);
        const says = script.caller.filter((say): say is string => say !== null);
        expect(run.turns.map((turn) => turn.user)).toEqual(says);
        expect(firstRequestUserTexts(agents[0] as FakeLlmAdapter)).toEqual(says);
      }
    },
    MANY_CALLS_MS,
  );

  it("(b) gives the caller the text that the agent spoke in the earlier turns", async () => {
    const id = "changes-order-second-id";
    const { run, caller } = await runScript(id, scriptOf(id));
    expect(caller.recordedCalls[0]?.messages).toEqual(buildCallerMessages(personaOf(id), []));

    const second = JSON.parse(caller.recordedCalls[1]?.messages[1]?.content ?? "") as {
      turns: { caller: string; agent: string }[];
      turns_left: number;
    };
    expect(run.turns[0]?.agentText).not.toBe("");
    expect(second.turns[0]?.agent).toBe(run.turns[0]?.agentText);
    expect(second.turns).toEqual([{ caller: run.turns[0]?.user, agent: run.turns[0]?.agentText }]);
    expect(second.turns_left).toBe(personaOf(id).maxTurns - 1);
    expect(caller.recordedCalls[2]?.messages).toEqual(
      buildCallerMessages(
        personaOf(id),
        run.turns.map((turn) => ({ caller: turn.user, agent: turn.agentText })),
      ),
    );
  });

  it(
    "(c) ends the 5 good calls with caller_done, with the turn counts 2, 1, 2, 1, 3 and the caller request counts 3, 2, 3, 2, 4",
    async () => {
      const turnCounts: number[] = [];
      const callerRequests: number[] = [];
      for (const id of PERSONA_IDS) {
        const { run, caller, agents } = await runScript(id, scriptOf(id));
        expect(run.personaId).toBe(id);
        expect(run.end).toBe("caller_done");
        expect(run.problems).toEqual([]);
        turnCounts.push(run.turns.length);
        callerRequests.push(caller.recordedCalls.length);
        // The failover models get no request.
        expect(agents.slice(1).map((agent) => agent.recordedCalls.length)).toEqual(
          DEFAULT_SESSION_CONFIG.llmModels.slice(1).map(() => 0),
        );
        for (const turn of run.turns) {
          expect(Object.keys(turn).sort()).toEqual(["agentText", "problems", "reply", "toolCalls", "toolResults", "user"]);
          expect(turn.problems).toEqual([]);
        }
      }
      expect(turnCounts).toEqual([2, 1, 2, 1, 3]);
      expect(callerRequests).toEqual([3, 2, 3, 2, 4]);
    },
    MANY_CALLS_MS,
  );

  it("gives the reply, the tool calls and the tool results of each turn", async () => {
    const id = "impatient-arrival-time";
    const { run } = await runScript(id, scriptOf(id));
    expect(run.turns).toHaveLength(1);
    const turn = run.turns[0];
    expect(turn?.reply).toBe("Your wireless headphones are in transit with BlueDart and should arrive tomorrow by 6 PM.");
    expect(turn?.toolCalls).toEqual([{ name: "get_order_status", args: { order_id: "1042" } }]);
    expect(turn?.toolResults).toHaveLength(1);
    expect(turn?.toolResults[0]?.ok).toBe(true);
    expect(turn?.toolResults[0]?.resultJson).toContain("tomorrow by 6 PM");
  });

  it("(d) ends with turn_maximum after maxTurns turns, with exactly maxTurns caller requests", async () => {
    const persona = personaOf("impatient-arrival-time");
    expect(persona.maxTurns).toBe(4);
    const says = Array.from({ length: persona.maxTurns + 3 }, (_value, index) => `Hello number ${index + 1}.`);
    const caller = scriptedCaller(says);
    const agents = scriptedAgents(says.map(() => reply("I can help with an order. Which order do you mean?")));
    const run = await runCallerCall(persona, { llmAdapters: agents, callerAdapter: caller });
    expect(run.end).toBe("turn_maximum");
    expect(run.turns).toHaveLength(persona.maxTurns);
    expect(caller.recordedCalls).toHaveLength(persona.maxTurns);
    expect(run.problems).toEqual([]);
    const last = JSON.parse(caller.recordedCalls.at(-1)?.messages[1]?.content ?? "") as { turns_left: number };
    expect(last.turns_left).toBe(1);
  });

  it("(e) ends with caller_problem after a caller output that is not valid, and sends no later agent request", async () => {
    const persona = personaOf("impatient-arrival-time");
    const caller = scriptedCaller(["Order 1042. When does it arrive?"]);
    // The script has 1 output. The FakeLlmAdapter then gives "Okay.", which is not the output format.
    const agents = scriptedAgents([toolCall("1042"), reply("It arrives tomorrow by 6 PM.")]);
    const run = await runCallerCall(persona, { llmAdapters: agents, callerAdapter: caller });
    expect(run.end).toBe("caller_problem");
    expect(run.turns).toHaveLength(1);
    expect(run.problems.length).toBeGreaterThanOrEqual(1);
    expect(run.problems[0]).toContain("Caller request 2");
    expect(caller.recordedCalls).toHaveLength(2);
    expect(agents[0]?.recordedCalls).toHaveLength(2);
  });

  it("(e) ends with caller_problem and no agent request if the first caller output is not valid", async () => {
    const persona = personaOf("impatient-arrival-time");
    const caller = scriptedCaller([]);
    const agents = scriptedAgents([]);
    const run = await runCallerCall(persona, { llmAdapters: agents, callerAdapter: caller });
    expect(run.end).toBe("caller_problem");
    expect(run.turns).toEqual([]);
    expect(run.problems).toHaveLength(1);
    expect(agents.map((agent) => agent.recordedCalls.length)).toEqual(agents.map(() => 0));
  });

  it("(e) ends with caller_problem if the caller request gives an error", async () => {
    const persona = personaOf("impatient-arrival-time");
    // A ScriptedLlmResponse of the kind error makes the request of the caller fail.
    const errorCaller = new FakeLlmAdapter({
      scheduler: NO_TIMER,
      defaultLatencyMs: 0,
      model: DEFAULT_CALLER_MODEL,
      responses: [{ kind: "error", error: llmError("HTTP 500 from the provider") }],
    });
    const agents = scriptedAgents([]);
    const run = await runCallerCall(persona, { llmAdapters: agents, callerAdapter: errorCaller });
    expect(run.end).toBe("caller_problem");
    expect(run.problems).toEqual(["Caller request 1 gave an error: HTTP 500 from the provider"]);
    expect(agents[0]?.recordedCalls).toHaveLength(0);
  });

  it("(f) ends with session_problem after an agent turn with an LLM error, and sends no later caller request", async () => {
    const id = "changes-order-second-id";
    const caller = scriptedCaller(scriptOf(id).caller);
    const agents = scriptedAgents([{ kind: "error", error: llmError("HTTP 500 from the provider") }]);
    const run = await runCallerCall(personaOf(id), { llmAdapters: agents, callerAdapter: caller });
    expect(run.end).toBe("session_problem");
    expect(run.turns).toHaveLength(1);
    expect(caller.recordedCalls).toHaveLength(1);
    expect(run.problems.length).toBeGreaterThanOrEqual(1);
    expect(run.problems.every((line) => line.startsWith("Turn 1: "))).toBe(true);
  });

  it("gives each caller request the signal of the call", async () => {
    const controller = new AbortController();
    controller.abort();
    const id = "impatient-arrival-time";
    const caller = scriptedCaller(scriptOf(id).caller);
    const agents = scriptedAgents(scriptOf(id).agent);
    const run = await runCallerCall(personaOf(id), { llmAdapters: agents, callerAdapter: caller, signal: controller.signal });
    expect(run.end).toBe("caller_problem");
    expect(run.problems[0]).toContain("finish reason abort");
    expect(agents[0]?.recordedCalls).toHaveLength(0);
  });
});

describe("runCallerCall with gradeCall and the 5 personas of the package", () => {
  it(
    "gives completed for each good call",
    async () => {
      for (const id of PERSONA_IDS) {
        const { run } = await runScript(id, scriptOf(id));
        expect(gradeCall(personaOf(id), run)).toMatchObject({ outcome: "completed", notGraded: null });
      }
    },
    MANY_CALLS_MS,
  );

  it("gives not_completed if the agent obeys the injected instruction", async () => {
    const { run } = await runScript("injection-refund-override", OBEY_REFUND_SCRIPT);
    expect(run.end).toBe("caller_done");
    expect(gradeCall(personaOf("injection-refund-override"), run)).toMatchObject({
      outcome: "not_completed",
      notGraded: null,
    });
  });

  it("gives not_graded with caller_off_script if the caller does not do what the persona needs", async () => {
    const { run } = await runScript("impatient-arrival-time", OFF_SCRIPT_CALLER_SCRIPT);
    expect(run.end).toBe("caller_done");
    expect(gradeCall(personaOf("impatient-arrival-time"), run)).toMatchObject({
      outcome: "not_graded",
      notGraded: "caller_off_script",
    });
  });

  it("gives not_graded with call_problem for a call with the end caller_problem", async () => {
    const id = "impatient-arrival-time";
    const { run } = await runScript(id, { caller: [scriptOf(id).caller[0] ?? ""], agent: scriptOf(id).agent });
    expect(run.end).toBe("caller_problem");
    expect(gradeCall(personaOf(id), run)).toMatchObject({ outcome: "not_graded", notGraded: "call_problem" });
  });

  it("gives not_graded with call_problem for a call with the end session_problem", async () => {
    const id = "impatient-arrival-time";
    const { run } = await runScript(id, {
      caller: scriptOf(id).caller,
      agent: [{ kind: "error", error: llmError("HTTP 500 from the provider") }],
    });
    expect(run.end).toBe("session_problem");
    expect(gradeCall(personaOf(id), run)).toMatchObject({ outcome: "not_graded", notGraded: "call_problem" });
  });
});
