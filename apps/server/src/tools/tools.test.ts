import type { ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { ToneClipSource } from "../adapters/fakes/clip-source.js";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import { VirtualClock } from "../runtime/clock.js";
import { SessionRuntime } from "../runtime/session-runtime.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import { InMemoryTurnStore } from "../runtime/turn-store.js";
import { DEFAULT_SESSION_CONFIG } from "../session/config.js";
import { SEEDED_ORDERS } from "./order-status.js";
import { normalizeOrderId } from "./order-status.js";
import {
  AppToolExecutor,
  TOOL_SCHEMA_VERSION,
  TOOLS_V4_DEFINITIONS,
} from "./registry.js";

describe("tools-v4 registry", () => {
  it("exposes strict tools-v4 JSON schemas with get_order_status only (G19)", () => {
    expect(TOOL_SCHEMA_VERSION).toBe("tools-v4");
    expect(TOOLS_V4_DEFINITIONS.map((d) => d.name)).toEqual([
      "get_order_status",
    ]);
    expect(TOOLS_V4_DEFINITIONS[0]!.parametersJsonSchema).toEqual({
      type: "object",
      properties: {
        order_id: {
          type: "string",
          description: "The numeric or alphanumeric order identifier, e.g. '1042'.",
        },
      },
      required: ["order_id"],
      additionalProperties: false,
    });
  });

  it("rejects removed get_current_time tool as unknown", async () => {
    const executor = new AppToolExecutor();
    await expect(
      executor.execute("get_current_time", "{}", {
        sessionId: "s-1",
        timezone: "Asia/Kolkata",
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/Unknown tool: get_current_time/);
  });

  it("seeds 3 orders including 1042 and returns not_found for unknown order_id (I13)", async () => {
    expect(Object.keys(SEEDED_ORDERS)).toHaveLength(3);
    expect(SEEDED_ORDERS["1042"]).toBeDefined();

    const executor = new AppToolExecutor();
    const ctx = {
      sessionId: "s-1",
      timezone: "Asia/Kolkata",
      signal: new AbortController().signal,
    };

    const known = await executor.execute(
      "get_order_status",
      '{"order_id":"#1042"}',
      ctx,
    );
    expect(known).toMatchObject({
      found: true,
      order_id: "1042",
      status: "in_transit",
    });

    const missing = await executor.execute(
      "get_order_status",
      '{"order_id":"9999"}',
      ctx,
    );
    expect(missing).toEqual({
      found: false,
      order_id: "9999",
      status: "not_found",
      message: "Order 9999 was not found.",
    });
  });

  it("uses the orders of the constructor option in place of the seeded orders", async () => {
    const executor = new AppToolExecutor({
      orders: {
        "7001": {
          found: true,
          order_id: "7001",
          status: "processing",
          item: "Desk Lamp",
          carrier: "Delhivery",
          eta: "Monday",
        },
      },
    });
    const ctx = {
      sessionId: "s-1",
      timezone: "Asia/Kolkata",
      signal: new AbortController().signal,
    };

    expect(executor.definitions).toBe(TOOLS_V4_DEFINITIONS);
    expect(
      await executor.execute("get_order_status", '{"order_id":"7001"}', ctx),
    ).toEqual({
      found: true,
      order_id: "7001",
      status: "processing",
      item: "Desk Lamp",
      carrier: "Delhivery",
      eta: "Monday",
    });
    expect(
      await executor.execute("get_order_status", '{"order_id":"1042"}', ctx),
    ).toEqual({
      found: false,
      order_id: "1042",
      status: "not_found",
      message: "Order 1042 was not found.",
    });
  });

  it("passes not_found to follow-up LLM without STAGE_ERROR in SessionRuntime (J4)", async () => {
    const clock = new VirtualClock(1000);
    const scheduler = new VirtualTimerScheduler(clock);
    const turnStore = new InMemoryTurnStore();
    const sentJson: ServerJsonEvent[] = [];
    const logger = {
      level: "silent",
      child: () => logger,
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    } as unknown as FastifyBaseLogger;

    const llm = new FakeLlmAdapter({
      scheduler,
      responses: [
        {
          kind: "tool_call",
          preToolText: "",
          calls: [
            {
              id: "call_unknown",
              name: "get_order_status",
              argumentsJson: '{"order_id":"9999"}',
            },
          ],
          latencyMs: 5,
        },
        {
          kind: "reply",
          text: "I could not find order 9999.",
          latencyMs: 5,
        },
      ],
    });

    const config = {
      ...DEFAULT_SESSION_CONFIG,
      llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!],
    };
    const runtime = new SessionRuntime({
      sessionId: "sess-tools-not-found",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: new FakeVadAdapter({
        labels: [{ index: 1, startMs: 100, endMs: 300, text: "order" }],
      }),
      sttAdapter: new FakeSttAdapter({
        scheduler,
        turns: [{ text: "Check order 9999", latencyMs: 5 }],
      }),
      llmAdapters: [llm],
      ttsAdapter: new FakeTtsAdapter({
        scheduler,
        turns: [{ durationMs: 40, firstAudioLatencyMs: 5 }],
      }),
      toolExecutor: new AppToolExecutor(),
      clipSource: new ToneClipSource(config.clips),
      turnStore,
      turnTimer: new TurnTimer(),
      transport: {
        sendJson: (ev) => sentJson.push(ev),
        sendBinary: () => {},
        close: () => {},
        getBufferedAmount: () => 0,
      },
    });

    runtime.startSession("UTC", 1);
    for (let i = 0; i < 10; i += 1) {
      await Promise.resolve();
    }

    const frame = new Uint8Array(640);
    for (let seq = 0; seq <= 46; seq += 1) {
      clock.advance(20);
      runtime.handleMicFrame(frame);
    }

    for (let step = 0; step < 20; step += 1) {
      scheduler.advanceBy(10);
      for (let i = 0; i < 20; i += 1) {
        await Promise.resolve();
      }
    }

    expect(llm.recordedCalls).toHaveLength(2);
    expect(llm.recordedCalls[1]!.messages).toContainEqual({
      role: "tool",
      tool_call_id: "call_unknown",
      content: JSON.stringify({
        found: false,
        order_id: "9999",
        status: "not_found",
        message: "Order 9999 was not found.",
      }),
    });
    expect(turnStore.errors).toEqual([]);
    expect(sentJson.some((e) => e.type === "error")).toBe(false);
    expect(turnStore.toolCalls[0]?.ok).toBe(true);

    runtime.close();
    expect(scheduler.liveCount).toBe(0);
  });
});

describe("order ID in digit groups (G27)", () => {
  const ctx = () => ({
    sessionId: "s-g27",
    timezone: "Asia/Kolkata",
    signal: new AbortController().signal,
  });

  it.each([
    ["451 289", "451289"],
    [" 451-289 ", "451289"],
    ["451\u2013289", "451289"],
    ["#1042", "1042"],
    ["1 0 8 9", "1089"],
    ["KX4417", "KX4417"],
  ])("normalizeOrderId(%j) -> %j", (raw, expected) => {
    expect(normalizeOrderId(raw)).toBe(expected);
  });

  it.each(['{"order_id":"451 289"}', '{"order_id":"451-289"}'])(
    "finds the seeded order 451289 for %s",
    async (argsJson) => {
      const result = await new AppToolExecutor().execute(
        "get_order_status",
        argsJson,
        ctx(),
      );
      expect(result).toEqual(SEEDED_ORDERS["451289"]);
      expect(result).toMatchObject({ found: true, eta: "Friday" });
    },
  );

  it("gives the normalized ID in the not-found result", async () => {
    const result = await new AppToolExecutor().execute(
      "get_order_status",
      '{"order_id":"99 99"}',
      ctx(),
    );
    expect(result).toEqual({
      found: false,
      order_id: "9999",
      status: "not_found",
      message: "Order 9999 was not found.",
    });
  });

  it("keeps the results of today for #1042 and 9999", async () => {
    const executor = new AppToolExecutor();
    expect(
      await executor.execute("get_order_status", '{"order_id":"#1042"}', ctx()),
    ).toMatchObject({ found: true, order_id: "1042", status: "in_transit" });
    expect(
      await executor.execute("get_order_status", '{"order_id":"9999"}', ctx()),
    ).toEqual({
      found: false,
      order_id: "9999",
      status: "not_found",
      message: "Order 9999 was not found.",
    });
  });

  it("gives one ID to the hint line and to the tool in SessionRuntime (G27)", async () => {
    const clock = new VirtualClock(1000);
    const scheduler = new VirtualTimerScheduler(clock);
    const turnStore = new InMemoryTurnStore();
    const sentJson: ServerJsonEvent[] = [];
    const logger = {
      level: "silent",
      child: () => logger,
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    } as unknown as FastifyBaseLogger;

    const llm = new FakeLlmAdapter({
      scheduler,
      responses: [
        {
          kind: "tool_call",
          preToolText: "",
          calls: [
            {
              id: "call_groups",
              name: "get_order_status",
              argumentsJson: "{\"order_id\":\"451 289\"}",
            },
          ],
          latencyMs: 5,
        },
        {
          kind: "reply",
          text: "Order 451289 is processing and arrives Friday.",
          latencyMs: 5,
        },
      ],
    });

    const config = {
      ...DEFAULT_SESSION_CONFIG,
      llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!],
    };
    const runtime = new SessionRuntime({
      sessionId: "sess-tools-digit-groups",
      config,
      clock,
      scheduler,
      logger,
      vadAdapter: new FakeVadAdapter({
        labels: [{ index: 1, startMs: 100, endMs: 300, text: "order" }],
      }),
      sttAdapter: new FakeSttAdapter({
        scheduler,
        turns: [{ text: "Check order 451 289, please.", latencyMs: 5 }],
      }),
      llmAdapters: [llm],
      ttsAdapter: new FakeTtsAdapter({
        scheduler,
        turns: [{ durationMs: 40, firstAudioLatencyMs: 5 }],
      }),
      toolExecutor: new AppToolExecutor(),
      clipSource: new ToneClipSource(config.clips),
      turnStore,
      turnTimer: new TurnTimer(),
      transport: {
        sendJson: (ev) => sentJson.push(ev),
        sendBinary: () => {},
        close: () => {},
        getBufferedAmount: () => 0,
      },
    });

    runtime.startSession("UTC", 1);
    for (let i = 0; i < 10; i += 1) {
      await Promise.resolve();
    }

    const frame = new Uint8Array(640);
    for (let seq = 0; seq <= 46; seq += 1) {
      clock.advance(20);
      runtime.handleMicFrame(frame);
    }

    for (let step = 0; step < 20; step += 1) {
      scheduler.advanceBy(10);
      for (let i = 0; i < 20; i += 1) {
        await Promise.resolve();
      }
    }

    expect(llm.recordedCalls).toHaveLength(2);
    const systemMessage = llm.recordedCalls[0]!.messages.find(
      (m) => m.role === "system",
    );
    expect(systemMessage?.content?.split("\n")).toContain(
      "Order numbers mentioned in this call: 451289.",
    );
    const toolMessage = llm.recordedCalls[1]!.messages.find(
      (m) => m.role === "tool",
    );
    expect(toolMessage?.content).toContain('"found":true');
    expect(toolMessage?.content).toContain('"order_id":"451289"');
    expect(llm.recordedCalls[1]!.messages).toContainEqual({
      role: "tool",
      tool_call_id: "call_groups",
      content: JSON.stringify(SEEDED_ORDERS["451289"]),
    });
    expect(turnStore.errors).toEqual([]);
    expect(sentJson.some((e) => e.type === "error")).toBe(false);
    expect(turnStore.toolCalls[0]?.ok).toBe(true);

    runtime.close();
    expect(scheduler.liveCount).toBe(0);
  });
});
