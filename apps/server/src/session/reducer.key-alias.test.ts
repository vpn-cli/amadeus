import { describe, expect, it } from "vitest";
import { ev, makeContext } from "./__test__/builders.js";
import { DEFAULT_SESSION_CONFIG } from "./config.js";
import { reduceWithState } from "./emit-state.js";
import type { Effect, LlmModelEntry, SessionConfig } from "./types.js";

// A chain of one Groq model on 2 keys, as the factory makes it with GROQ_API_KEY_FALLBACKS.
const MODEL = "qwen/qwen3.8-27b";
const ENTRY = {
  provider: "groq",
  model: MODEL,
  reasoningEffort: "low",
  reasoningFormat: "parsed",
} as const satisfies LlmModelEntry;
const KEYED_CONFIG: SessionConfig = {
  ...DEFAULT_SESSION_CONFIG,
  llmModels: [
    { ...ENTRY, keyAlias: "GROQ_API_KEY" },
    { ...ENTRY, keyAlias: "GROQ_API_KEY_2" },
  ],
};

function thinkingAt(llmModelIndex: number) {
  return makeContext({
    state: "THINKING",
    activeTurnId: 1,
    activeTurnKind: "reply",
    nextTurnId: 2,
    reqGen: 1,
    llmModelIndex,
    toolUseRetried: false,
    timerGen: { llm_first_token: 1, llm_budget: 1 },
  });
}

function stageErrorLogs(effects: readonly Effect[]): Array<Record<string, unknown>> {
  return effects.flatMap((e) =>
    e.type === "log" && e.event === "stage_error" ? [e.details as Record<string, unknown>] : [],
  );
}

function persistedMessages(effects: readonly Effect[]): string[] {
  return effects.flatMap((e) => (e.type === "persist_error" ? [e.message] : []));
}

describe("session reducer: key alias of the LLM chain entry in stage_error logs", () => {
  it("a failover log gives the key alias of the entry that failed; the error message has no alias", () => {
    const res = reduceWithState(
      thinkingAt(0),
      ev.stageError({
        stage: "llm",
        code: "llm_rate_limit",
        recoverable: true,
        turnId: 1,
        reqGen: 1,
        preFirstToken: true,
        at: 400,
      }),
      KEYED_CONFIG,
    );
    expect(res.state.llmModelIndex).toBe(1);
    expect(stageErrorLogs(res.effects)).toEqual([
      {
        stage: "llm",
        code: "llm_rate_limit",
        model: MODEL,
        keyAlias: "GROQ_API_KEY",
        modelIndex: 0,
        turnId: 1,
        reqGen: 1,
        action: "failover",
      },
    ]);
    expect(persistedMessages(res.effects)).toEqual([`[failover model=${MODEL}] llm_rate_limit`]);
    expect(res.effects).toContainEqual({ type: "start_llm", turnId: 1, reqGen: 2, modelIndex: 1 });
  });

  it("a retry log gives the key alias of the entry", () => {
    const res = reduceWithState(
      thinkingAt(1),
      ev.stageError({
        stage: "llm",
        code: "llm_tool_use_failed",
        recoverable: true,
        turnId: 1,
        reqGen: 1,
        at: 400,
      }),
      KEYED_CONFIG,
    );
    const logs = stageErrorLogs(res.effects);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ action: "retry", keyAlias: "GROQ_API_KEY_2", modelIndex: 1 });
  });

  it("a fallback log at the end of the chain gives the key alias of the last entry", () => {
    const res = reduceWithState(
      thinkingAt(1),
      ev.stageError({
        stage: "llm",
        code: "llm_rate_limit",
        recoverable: true,
        turnId: 1,
        reqGen: 1,
        preFirstToken: true,
        at: 400,
      }),
      KEYED_CONFIG,
    );
    const logs = stageErrorLogs(res.effects);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ action: "fallback", keyAlias: "GROQ_API_KEY_2", modelIndex: 1 });
  });

  it("with no key alias in the chain, no stage_error log has a keyAlias field", () => {
    const res = reduceWithState(
      thinkingAt(0),
      ev.stageError({
        stage: "llm",
        code: "llm_rate_limit",
        recoverable: true,
        turnId: 1,
        reqGen: 1,
        preFirstToken: true,
        at: 400,
      }),
      DEFAULT_SESSION_CONFIG,
    );
    const logs = stageErrorLogs(res.effects);
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toHaveProperty("keyAlias");
  });
});
