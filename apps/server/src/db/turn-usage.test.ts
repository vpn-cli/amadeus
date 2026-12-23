import { afterEach, describe, expect, it } from "vitest";
import type { TurnUsageRow } from "../usage/types.js";
import { openDatabase, type DatabaseHandle } from "./client.js";
import { TurnRepository } from "./repo.js";

// Locked verifier test (run 20261223-2357-cost, subtask S2). Do not edit.

const SESSION_ID = "55555555-5555-4555-8555-555555555555";
const OTHER_SESSION_ID = "66666666-6666-4666-8666-666666666666";

const ZERO = {
  sttAudioMs: 0,
  llmPromptTokens: 0,
  llmCompletionTokens: 0,
  llmRequests: 0,
  llmRequestsWithoutUsage: 0,
  ttsChars: 0,
} as const;

function usageRow(
  key: Pick<TurnUsageRow, "turnId" | "stage" | "adapter" | "model">,
  counters: Partial<Omit<TurnUsageRow, "turnId" | "stage" | "adapter" | "model">> = {},
): TurnUsageRow {
  return { ...key, ...ZERO, ...counters };
}

describe("turn_usage repository", () => {
  const handles: DatabaseHandle[] = [];

  afterEach(() => {
    for (const handle of handles.splice(0)) {
      handle.close();
    }
  });

  function setup(): { readonly repo: TurnRepository } {
    const handle = openDatabase(":memory:");
    handles.push(handle);
    const repo = new TurnRepository(handle.db);
    for (const id of [SESSION_ID, OTHER_SESSION_ID]) {
      repo.createSession({
        id,
        startedAt: 1_700_000_000_000,
        timezone: "UTC",
        config: { mode: "agent" },
      });
    }
    return { repo };
  }

  it("flushTurn adds usage rows, and a second flush of the same key adds the counters", () => {
    const { repo } = setup();
    const key = { turnId: 1, stage: "stt", adapter: "fake-stt", model: "" } as const;

    repo.flushTurn({ sessionId: SESSION_ID, usage: [usageRow(key, { sttAudioMs: 100 })] });
    expect(repo.getTurnUsage(SESSION_ID)).toEqual([usageRow(key, { sttAudioMs: 100 })]);

    repo.flushTurn({ sessionId: SESSION_ID, usage: [usageRow(key, { sttAudioMs: 40 })] });
    expect(repo.getTurnUsage(SESSION_ID)).toEqual([usageRow(key, { sttAudioMs: 140 })]);

    // Each of the 6 counters is added.
    const llmKey = { turnId: 1, stage: "llm", adapter: "fake-llm", model: "fake-qwen" } as const;
    const counters = {
      sttAudioMs: 1,
      llmPromptTokens: 2,
      llmCompletionTokens: 3,
      llmRequests: 4,
      llmRequestsWithoutUsage: 5,
      ttsChars: 6,
    };
    repo.flushTurn({ sessionId: SESSION_ID, usage: [usageRow(llmKey, counters)] });
    repo.flushTurn({ sessionId: SESSION_ID, usage: [usageRow(llmKey, counters)] });
    expect(repo.getTurnUsage(SESSION_ID)).toEqual([
      usageRow(key, { sttAudioMs: 140 }),
      usageRow(llmKey, {
        sttAudioMs: 2,
        llmPromptTokens: 4,
        llmCompletionTokens: 6,
        llmRequests: 8,
        llmRequestsWithoutUsage: 10,
        ttsChars: 12,
      }),
    ]);

    // The usage of a session is not in a different session.
    expect(repo.getTurnUsage(OTHER_SESSION_ID)).toEqual([]);
  });

  it("endSession adds usage rows, and getTurnUsage gives the rows in the order of compareUsageKeys", () => {
    const { repo } = setup();
    const tts2 = usageRow(
      { turnId: 2, stage: "tts", adapter: "fake-tts", model: "" },
      { ttsChars: 31 },
    );
    const llm1 = usageRow(
      { turnId: 1, stage: "llm", adapter: "fake-llm", model: "fake-qwen" },
      { llmPromptTokens: 20, llmCompletionTokens: 10, llmRequests: 1 },
    );
    const stt1 = usageRow(
      { turnId: 1, stage: "stt", adapter: "fake-stt", model: "" },
      { sttAudioMs: 1100 },
    );

    repo.endSession({
      sessionId: SESSION_ID,
      endedAt: 1_700_000_005_750,
      endReason: "user_end_call",
      usage: [tts2, llm1, stt1],
    });

    expect(repo.getTurnUsage(SESSION_ID)).toEqual([stt1, llm1, tts2]);
    expect(repo.getSession(SESSION_ID)?.session.ended_at).toBe(1_700_000_005_750);
  });

  it("getTurnUsage gives an empty list for a session with no usage and for an unknown session", () => {
    const { repo } = setup();
    expect(repo.getTurnUsage(SESSION_ID)).toEqual([]);
    expect(repo.getTurnUsage("77777777-7777-4777-8777-777777777777")).toEqual([]);
  });
});
