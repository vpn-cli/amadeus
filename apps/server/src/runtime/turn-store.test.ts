import { describe, expect, it } from "vitest";
import { InMemoryTurnStore } from "./turn-store.js";

describe("InMemoryTurnStore", () => {
  it("stores user, agent, clip, tool calls, metrics, errors, and session end", () => {
    const store = new InMemoryTurnStore();
    store.upsertUserTurn(1, "Check order", 1000);
    store.upsertUserTurn(1, "Check order 1042", 1050);

    expect(store.turns).toHaveLength(1);
    expect(store.turns[0]!.text).toBe("Check order 1042");

    store.enqueueToolCall({
      turnId: 1,
      callId: "c1",
      name: "get_order_status",
      argsJson: '{"order_id":"1042"}',
      resultJson: '{"status":"shipped"}',
      ok: true,
      durationMs: 12,
      createdAt: 1060,
    });
    store.commitAgentTurn({
      turnId: 1,
      text: "Your order 1042 has shipped.",
      ackText: "",
      replyText: "Your order 1042 has shipped.",
      playedMs: 1200,
      interrupted: false,
      heardEstimated: false,
      createdAt: 1200,
    });
    store.storeClipTurn({
      turnId: 2,
      clip: "goodbye",
      text: "Goodbye.",
      createdAt: 2000,
    });
    store.persistError({
      turnId: 1,
      stage: "llm",
      code: "rate_limit",
      message: "429",
      recoverable: true,
      at: 1100,
    });
    store.persistSessionEnd("user_end_call", 2500);

    expect(store.turns).toHaveLength(3);
    expect(store.toolCalls).toHaveLength(1);
    expect(store.errors).toHaveLength(1);
    expect(store.sessionEnd).toEqual({ reason: "user_end_call", at: 2500 });
    expect(store.getLlmHistory()).toEqual([
      { role: "user", content: "Check order 1042" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "c1",
            name: "get_order_status",
            argumentsJson: '{"order_id":"1042"}',
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "c1",
        content: '{"status":"shipped"}',
      },
      { role: "assistant", content: "Your order 1042 has shipped." },
    ]);
  });

  it("preserves model ackText on tool-call assistant history and omits empty tool blocks", () => {
    const store = new InMemoryTurnStore();
    store.upsertUserTurn(1, "Check order 1042", 100);
    store.enqueueToolCall({
      turnId: 1,
      callId: "c1",
      name: "get_order_status",
      argsJson: '{"order_id":"1042"}',
      resultJson: '{"status":"in_transit"}',
      ok: true,
      durationMs: 10,
      createdAt: 110,
    });
    store.commitAgentTurn({
      turnId: 1,
      text: "Let me check. Order 1042 is in transit.",
      ackText: "Let me check.",
      replyText: "Order 1042 is in transit.",
      playedMs: 900,
      interrupted: false,
      heardEstimated: false,
      createdAt: 200,
    });
    store.upsertUserTurn(2, "Thanks", 300);
    store.commitAgentTurn({
      turnId: 2,
      text: "You are welcome.",
      ackText: "",
      replyText: "You are welcome.",
      playedMs: 500,
      interrupted: false,
      heardEstimated: false,
      createdAt: 400,
    });

    expect(store.getLlmHistory()).toEqual([
      { role: "user", content: "Check order 1042" },
      {
        role: "assistant",
        content: "Let me check.",
        tool_calls: [
          {
            id: "c1",
            name: "get_order_status",
            argumentsJson: '{"order_id":"1042"}',
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "c1",
        content: '{"status":"in_transit"}',
      },
      { role: "assistant", content: "Order 1042 is in transit." },
      { role: "user", content: "Thanks" },
      { role: "assistant", content: "You are welcome." },
    ]);
  });

  it("drops aborted turns excluded from history and caps history at ~1,500 tokens", () => {
    const store = new InMemoryTurnStore();
    store.upsertUserTurn(1, "Turn 1", 100);
    store.flushTurnMetrics(
      {
        turn_id: 1,
        t0_seq: 1,
        vad_end_ms: 576,
        stt_final_ms: 80,
        llm_first_token_ms: null,
        first_sentence_ms: null,
        tool_ms: null,
        ack_audio_ms: null,
        tts_first_audio_ms: null,
        total_ms: null,
        total_client_ms: null,
        client_latency_source: null,
        llm_provider: null,
        outcome: "aborted",
        interrupted: false,
      },
      { excludeFromHistory: true },
    );

    const longText = "word ".repeat(500); // ~625 tokens
    for (let id = 2; id <= 5; id += 1) {
      store.upsertUserTurn(id, `Question ${id}`, id * 100);
      store.commitAgentTurn({
        turnId: id,
        text: `${id}: ${longText}`,
        ackText: "",
        replyText: `${id}: ${longText}`,
        playedMs: 500,
        interrupted: false,
        heardEstimated: false,
        createdAt: id * 100 + 50,
      });
    }

    const history = store.getLlmHistory(1500);
    // Turn 1 excluded, oldest long turns dropped so total stays <= 1500 tokens (~2 turns fit).
    expect(history.some((m) => m.content === "Turn 1")).toBe(false);
    expect(history.length).toBeLessThanOrEqual(4);
    expect(history.at(-1)?.content).toContain("5:");
  });
});
