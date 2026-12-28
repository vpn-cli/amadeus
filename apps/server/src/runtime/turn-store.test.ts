import { describe, expect, it } from "vitest";
import type { LlmMessage } from "../adapters/types.js";
import {
  estimateMessageTokens,
  InMemoryTurnStore,
  type StoredTurnMetrics,
} from "./turn-store.js";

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
      { role: "tool", tool_call_id: "c1", content: '{"status":"shipped"}' },
      { role: "assistant", content: "Your order 1042 has shipped." },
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
        first_sentence_start_ms: null,
        tool_start_ms: null,
        ack_audio_ms: null,
        tts_first_audio_ms: null,
        total_ms: null,
        total_client_ms: null,
        client_latency_source: null,
        detect_to_stop_ms: null,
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

describe("InMemoryTurnStore LLM history with tool exchanges (G25)", () => {
  const ORDER_1042 = '{"order_id":"1042","status":"in_transit","carrier":"BlueDart"}';

  function commit(
    store: InMemoryTurnStore,
    turnId: number,
    text: string,
    extra: { readonly ackText?: string; readonly interrupted?: boolean } = {},
  ): void {
    store.commitAgentTurn({
      turnId,
      text,
      ackText: extra.ackText ?? "",
      replyText: text,
      playedMs: 500,
      interrupted: extra.interrupted ?? false,
      heardEstimated: false,
      createdAt: turnId * 100 + 50,
    });
  }

  function tool(
    store: InMemoryTurnStore,
    turnId: number,
    callId: string,
    argsJson: string,
    resultJson: string,
    ok = true,
  ): void {
    store.enqueueToolCall({
      turnId,
      callId,
      name: "get_order_status",
      argsJson,
      resultJson,
      ok,
      durationMs: 10,
      createdAt: turnId * 100 + 10,
    });
  }

  function abortedMetrics(turnId: number): StoredTurnMetrics {
    return {
      turn_id: turnId,
      t0_seq: null,
      vad_end_ms: null,
      stt_final_ms: null,
      llm_first_token_ms: null,
      first_sentence_ms: null,
      tool_ms: null,
      first_sentence_start_ms: null,
      tool_start_ms: null,
      ack_audio_ms: null,
      tts_first_audio_ms: null,
      total_ms: null,
      total_client_ms: null,
      client_latency_source: null,
      detect_to_stop_ms: null,
      llm_provider: null,
      outcome: "aborted",
      interrupted: false,
    };
  }

  function expectNoOrphanToolMessage(history: readonly LlmMessage[]): void {
    const announced = new Set<string>();
    for (const msg of history) {
      for (const tc of msg.tool_calls ?? []) {
        announced.add(tc.id);
      }
      if (msg.role === "tool") {
        expect(announced.has(msg.tool_call_id!)).toBe(true);
      }
    }
    if (history.length > 0) {
      expect(history[0]!.role).toBe("user");
    }
  }

  it("keeps the tool exchange of 2 tool turns in a 3-turn call, in turn order, with the real call IDs", () => {
    const store = new InMemoryTurnStore();
    store.upsertUserTurn(1, "Check order 1042", 100);
    tool(store, 1, "call_abc", '{"order_id":"1042"}', ORDER_1042);
    commit(store, 1, "Good news! Order 1042 is in transit with BlueDart.");
    store.upsertUserTurn(2, "Thanks!", 200);
    commit(store, 2, "You're welcome.");
    store.upsertUserTurn(3, "Can you check it again to be sure?", 300);
    tool(store, 3, "call_def", '{"order_id":"1042"}', ORDER_1042);
    commit(store, 3, "Sure thing. It's still in transit.", { ackText: "" });

    expect(store.getLlmHistory()).toEqual([
      { role: "user", content: "Check order 1042" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_abc", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' }],
      },
      { role: "tool", tool_call_id: "call_abc", content: ORDER_1042 },
      { role: "assistant", content: "Good news! Order 1042 is in transit with BlueDart." },
      { role: "user", content: "Thanks!" },
      { role: "assistant", content: "You're welcome." },
      { role: "user", content: "Can you check it again to be sure?" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_def", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' }],
      },
      { role: "tool", tool_call_id: "call_def", content: ORDER_1042 },
      { role: "assistant", content: "Sure thing. It's still in transit." },
    ]);
  });

  it("puts 2 tool calls of one turn in one tool_calls message, followed by one tool message for each call", () => {
    const store = new InMemoryTurnStore();
    store.upsertUserTurn(1, "Check orders 1042 and 1089", 100);
    tool(store, 1, "c1", '{"order_id":"1042"}', ORDER_1042);
    tool(store, 1, "c2", '{"order_id":"1089"}', '{"order_id":"1089","status":"delivered"}');
    commit(store, 1, "1042 is in transit, and 1089 was delivered.", {
      ackText: "Let me check both.",
    });

    expect(store.getLlmHistory()).toEqual([
      { role: "user", content: "Check orders 1042 and 1089" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c1", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' },
          { id: "c2", name: "get_order_status", argumentsJson: '{"order_id":"1089"}' },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: ORDER_1042 },
      { role: "tool", tool_call_id: "c2", content: '{"order_id":"1089","status":"delivered"}' },
      { role: "assistant", content: "1042 is in transit, and 1089 was delivered." },
    ]);
  });

  it("keeps a tool error result as its error JSON and keeps one row for a repeated call ID", () => {
    const store = new InMemoryTurnStore();
    store.upsertUserTurn(1, "Check order 7777", 100);
    tool(store, 1, "c1", '{"order_id":"7777"}', '{"error":"tool_timeout"}', false);
    tool(store, 1, "c1", '{"order_id":"7777"}', '{"found":false}', true);
    commit(store, 1, "Sorry, I couldn't get that order right now.");

    expect(store.getLlmHistory()).toEqual([
      { role: "user", content: "Check order 7777" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", name: "get_order_status", argumentsJson: '{"order_id":"7777"}' }],
      },
      { role: "tool", tool_call_id: "c1", content: '{"error":"tool_timeout"}' },
      { role: "assistant", content: "Sorry, I couldn't get that order right now." },
    ]);
  });

  it("keeps the tool exchange and adds no assistant text message when heardCaptionText is empty", () => {
    const store = new InMemoryTurnStore();
    store.upsertUserTurn(1, "Where is order 1042?", 100);
    tool(store, 1, "c1", '{"order_id":"1042"}', ORDER_1042);
    commit(store, 1, "", { interrupted: true });
    store.upsertUserTurn(2, "Sorry, go on.", 200);
    commit(store, 2, "It's in transit with BlueDart.");

    expect(store.getLlmHistory()).toEqual([
      { role: "user", content: "Where is order 1042?" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' }],
      },
      { role: "tool", tool_call_id: "c1", content: ORDER_1042 },
      { role: "user", content: "Sorry, go on." },
      { role: "assistant", content: "It's in transit with BlueDart." },
    ]);
  });

  it("adds no tool messages for a turn that is excluded from the history (aborted)", () => {
    const store = new InMemoryTurnStore();
    store.upsertUserTurn(1, "Check order 1042", 100);
    tool(store, 1, "c1", '{"order_id":"1042"}', ORDER_1042);
    store.flushTurnMetrics(abortedMetrics(1), { excludeFromHistory: true });
    commit(store, 1, "Order 1042 is in transit.");
    store.upsertUserTurn(2, "Hello?", 200);
    commit(store, 2, "Hi there!");

    const history = store.getLlmHistory();
    expect(history).toEqual([
      { role: "user", content: "Hello?" },
      { role: "assistant", content: "Hi there!" },
    ]);
    expect(store.toolCalls).toHaveLength(1);
  });

  it("trims whole turns at the cap, oldest first, and leaves no tool message without its tool_calls message", () => {
    const store = new InMemoryTurnStore();
    const longResult = JSON.stringify({ order_id: "1042", note: "x".repeat(1600) }); // ~400 tokens
    for (let id = 1; id <= 6; id += 1) {
      store.upsertUserTurn(id, `Check order 1042, turn ${id}`, id * 100);
      tool(store, id, `call_${id}`, '{"order_id":"1042"}', longResult);
      commit(store, id, `Turn ${id}: it's in transit.`);
    }

    const full = store.getLlmHistory(100_000);
    expect(full).toHaveLength(6 * 4);
    const perTurnTokens = full
      .slice(0, 4)
      .reduce((sum, m) => sum + estimateMessageTokens(m), 0);

    for (const cap of [1500, perTurnTokens * 2, perTurnTokens * 2 - 1, perTurnTokens - 1, 1]) {
      const history = store.getLlmHistory(cap);
      const total = history.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
      expect(total).toBeLessThanOrEqual(cap);
      expect(history.length % 4).toBe(0);
      expectNoOrphanToolMessage(history);
      if (history.length > 0) {
        expect(history.at(-1)).toEqual({ role: "assistant", content: "Turn 6: it's in transit." });
      }
    }
    expect(store.getLlmHistory(perTurnTokens * 2)).toHaveLength(8);
    expect(store.getLlmHistory(perTurnTokens * 2)[0]).toEqual({
      role: "user",
      content: "Check order 1042, turn 5",
    });
    expect(store.getLlmHistory(perTurnTokens * 2 - 1)).toHaveLength(4);
    expect(store.getLlmHistory(perTurnTokens - 1)).toEqual([]);
  });

  it("counts tool names and arguments JSON in the token estimate of a tool_calls message", () => {
    const msg: LlmMessage = {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "c1", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' }],
    };
    // 16 + 19 = 35 chars -> ceil(35 / 4) = 9, plus 4 overhead.
    expect(estimateMessageTokens(msg)).toBe(13);
  });
});

describe("InMemoryTurnStore LLM history of interrupted replies (G35)", () => {
  const ORDER_1042 = '{"order_id":"1042","status":"in_transit","carrier":"BlueDart"}';

  function commit(store: InMemoryTurnStore, turnId: number, text: string, interrupted: boolean): void {
    store.commitAgentTurn({
      turnId,
      text,
      ackText: "",
      replyText: text,
      playedMs: 500,
      interrupted,
      heardEstimated: false,
      createdAt: turnId * 100 + 50,
    });
  }

  /** T4 to T6 of the live call of 2026-12-28 (session 43e31948): 2 interrupted replies. */
  function liveCallStore(): InMemoryTurnStore {
    const store = new InMemoryTurnStore();
    store.upsertUserTurn(1, "1042.", 100);
    store.enqueueToolCall({
      turnId: 1,
      callId: "c1",
      name: "get_order_status",
      argsJson: '{"order_id":"1042"}',
      resultJson: ORDER_1042,
      ok: true,
      durationMs: 10,
      createdAt: 110,
    });
    commit(store, 1, "Good news! Your order 1042 is in transit with BlueDart.", false);
    store.upsertUserTurn(2, "When will it arrive?", 200);
    commit(store, 2, "It should arrive...", true);
    store.upsertUserTurn(3, "Mhmm.", 300);
    commit(store, 3, "It should arrive...", true);
    return store;
  }

  const toolExchange: LlmMessage[] = [
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "c1", name: "get_order_status", argumentsJson: '{"order_id":"1042"}' }],
    },
    { role: "tool", tool_call_id: "c1", content: ORDER_1042 },
  ];

  it("gives no assistant text message for an interrupted reply with no complete heard sentence", () => {
    const store = liveCallStore();

    expect(store.getLlmHistory()).toEqual([
      { role: "user", content: "1042." },
      ...toolExchange,
      { role: "assistant", content: "Good news! Your order 1042 is in transit with BlueDart." },
      { role: "user", content: "When will it arrive?" },
      { role: "user", content: "Mhmm." },
    ]);
  });

  it("keeps the heard text with the cut mark in the stored turns", () => {
    const store = liveCallStore();

    expect(store.turns.filter((turn) => turn.role === "agent").map((turn) => turn.text)).toEqual([
      "Good news! Your order 1042 is in transit with BlueDart.",
      "It should arrive...",
      "It should arrive...",
    ]);
    expect(store.turns.filter((turn) => turn.role === "agent").map((turn) => turn.interrupted)).toEqual([
      false,
      true,
      true,
    ]);
  });

  it("tells if the call has an interrupted reply, also when the token cap drops that turn", () => {
    const store = new InMemoryTurnStore();
    expect(store.hasInterruptedReply()).toBe(false);
    store.upsertUserTurn(1, "Where is order 1042?", 100);
    commit(store, 1, "Your order 1042 has shipped.", false);
    store.storeClipTurn({ turnId: 2, clip: "fallback", text: "Sorry.", createdAt: 160 });
    expect(store.hasInterruptedReply()).toBe(false);

    // The caller heard no word of this reply.
    store.upsertUserTurn(3, "When will it arrive?", 300);
    commit(store, 3, "", true);
    expect(store.hasInterruptedReply()).toBe(true);

    store.upsertUserTurn(4, "Hello?", 400);
    commit(store, 4, "It should arrive tomorrow.", false);
    expect(store.getLlmHistory(1)).toEqual([]);
    expect(store.hasInterruptedReply()).toBe(true);
  });

  it("keeps the complete heard sentences of an interrupted reply and removes the cut words", () => {
    const store = new InMemoryTurnStore();
    store.upsertUserTurn(1, "Where is order 1042?", 100);
    commit(store, 1, "Your order 1042 has shipped. It...", true);
    store.upsertUserTurn(2, "Thanks.", 200);
    commit(store, 2, "You're welcome.", false);

    expect(store.getLlmHistory()).toEqual([
      { role: "user", content: "Where is order 1042?" },
      { role: "assistant", content: "Your order 1042 has shipped." },
      { role: "user", content: "Thanks." },
      { role: "assistant", content: "You're welcome." },
    ]);
  });

  it("keeps the tool exchange of an interrupted tool turn that has no complete heard sentence", () => {
    const store = new InMemoryTurnStore();
    store.upsertUserTurn(1, "Where is order 1042?", 100);
    store.enqueueToolCall({
      turnId: 1,
      callId: "c1",
      name: "get_order_status",
      argsJson: '{"order_id":"1042"}',
      resultJson: ORDER_1042,
      ok: true,
      durationMs: 10,
      createdAt: 110,
    });
    commit(store, 1, "Your order 1042 is in...", true);

    expect(store.getLlmHistory()).toEqual([{ role: "user", content: "Where is order 1042?" }, ...toolExchange]);
  });

  it("does not change an interrupted reply that the caller heard to the end of a sentence", () => {
    const store = new InMemoryTurnStore();
    store.upsertUserTurn(1, "Where is order 1042?", 100);
    commit(store, 1, "Your order 1042 has shipped.", true);

    expect(store.getLlmHistory()).toEqual([
      { role: "user", content: "Where is order 1042?" },
      { role: "assistant", content: "Your order 1042 has shipped." },
    ]);
  });

  it("does not change a reply that was not interrupted, also when the model ends it with ...", () => {
    const store = new InMemoryTurnStore();
    store.upsertUserTurn(1, "Can you check?", 100);
    commit(store, 1, "Let me think...", false);

    expect(store.getLlmHistory()).toEqual([
      { role: "user", content: "Can you check?" },
      { role: "assistant", content: "Let me think..." },
    ]);
  });

  it("applies the token cap to the text that the LLM gets", () => {
    const store = new InMemoryTurnStore();
    const longCut = `${"word ".repeat(400)}word...`; // about 500 tokens, no complete sentence
    store.upsertUserTurn(1, "Tell me all of it.", 100);
    commit(store, 1, longCut, true);
    store.upsertUserTurn(2, "Stop.", 200);
    commit(store, 2, "Okay.", false);

    // The heard text of turn 1 is over the cap of 100 tokens. Its text in the LLM history is not.
    expect(estimateMessageTokens({ role: "assistant", content: longCut })).toBeGreaterThan(100);
    expect(store.getLlmHistory(100)).toEqual([
      { role: "user", content: "Tell me all of it." },
      { role: "user", content: "Stop." },
      { role: "assistant", content: "Okay." },
    ]);
  });

  it("joins a heard text and its continuation into one reply (G37)", () => {
    for (const [interrupted, text, expected] of [
      [false, "it should arrive tomorrow. Bye.", "Your order has shipped, it should arrive tomorrow. Bye."],
      [true, "it should arrive tomorrow. B...", "Your order has shipped, it should arrive tomorrow."],
    ] as const) {
      const store = new InMemoryTurnStore();
      store.upsertUserTurn(1, "Where is it?", 100);
      commit(store, 1, "Your order has shipped, it sh...", true);
      store.commitAgentTurn({
        turnId: 3,
        text,
        ackText: "",
        replyText: text,
        playedMs: 900,
        interrupted,
        heardEstimated: false,
        createdAt: 200,
        continues: { turnId: 1, heardText: "Your order has shipped," },
      });
      expect(store.getLlmHistory()).toEqual([
        { role: "user", content: "Where is it?" },
        { role: "assistant", content: expected },
      ]);
    }
  });

  describe("the confirmation question of cancel_order", () => {
    const QUESTION_HEARD = "You want to cancel order 451289. Say yes to...";

    it("keeps the heard text of the last reply when it asks to cancel, as before G35", () => {
      const store = new InMemoryTurnStore();
      store.upsertUserTurn(1, "Cancel order 451289.", 100);
      commit(store, 1, QUESTION_HEARD, true);

      // The model and the spoken-confirmation guard read this message in the next turn.
      expect(store.getLlmHistory()).toEqual([
        { role: "user", content: "Cancel order 451289." },
        { role: "assistant", content: QUESTION_HEARD },
      ]);
    });

    it("gives only the complete sentences of that reply after the next turn", () => {
      const store = new InMemoryTurnStore();
      store.upsertUserTurn(1, "Cancel order 451289.", 100);
      commit(store, 1, QUESTION_HEARD, true);
      store.upsertUserTurn(2, "Yes.", 200);
      commit(store, 2, "Done. Order 451289 is cancelled.", false);

      expect(store.getLlmHistory()).toEqual([
        { role: "user", content: "Cancel order 451289." },
        { role: "assistant", content: "You want to cancel order 451289." },
        { role: "user", content: "Yes." },
        { role: "assistant", content: "Done. Order 451289 is cancelled." },
      ]);
    });

    it("does not keep the cut words of a last reply that the guard does not read as a question", () => {
      const store = new InMemoryTurnStore();
      store.upsertUserTurn(1, "Cancel order 451289.", 100);
      // The caller did not hear the word yes.
      commit(store, 1, "You want to cancel order 451289. Say...", true);

      expect(store.getLlmHistory()).toEqual([
        { role: "user", content: "Cancel order 451289." },
        { role: "assistant", content: "You want to cancel order 451289." },
      ]);
    });

    it("counts the turn before a turn with no committed agent text as the last reply", () => {
      const store = new InMemoryTurnStore();
      store.upsertUserTurn(1, "Cancel order 451289.", 100);
      commit(store, 1, QUESTION_HEARD, true);
      store.upsertUserTurn(2, "Yes.", 200);

      // Turn 2 has no committed agent text, so turn 1 is the last completed turn.
      expect(store.getLlmHistory().at(-1)).toEqual({ role: "assistant", content: QUESTION_HEARD });
    });
  });
});
