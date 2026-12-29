import type { ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { ToneClipSource } from "../adapters/fakes/clip-source.js";
import { FakeLlmAdapter, type ScriptedLlmResponse } from "../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../adapters/fakes/fake-vad.js";
import type { LlmMessage, ToolContext, ToolExecutor } from "../adapters/types.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import { VirtualClock } from "../runtime/clock.js";
import { SessionRuntime } from "../runtime/session-runtime.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import { InMemoryTurnStore } from "../runtime/turn-store.js";
import { DEFAULT_SESSION_CONFIG } from "../session/config.js";
import type { ConfirmingToolExecutor, TurnConfirmationInputs } from "./confirmation.js";
import { SEEDED_ORDERS, type SeededOrderRecord } from "./order-status.js";
import { AppToolExecutor, TOOLS_V4_ACTION_DEFINITIONS } from "./registry.js";

// Turn tests of the cancel_order tool with the spoken confirmation (run 20261225-0820-action, S3).
// The runtime reads the guard inputs (last agent reply, user text of the turn) and gives them
// to executeWithConfirmation. The LLM turns are scripted with FakeLlmAdapter. No key, no network.

const Q = "You want to cancel order 451289. Say yes to confirm.";
const REPEATED_Q = "Say yes if you want to cancel order 451289.";
const STATUS = "Order 451289 is processing and arrives Friday.";
const ORDERS: Readonly<Record<string, SeededOrderRecord>> = {
  "451289": SEEDED_ORDERS["451289"]!,
  "7001": { found: true, order_id: "7001", status: "processing", item: "Desk Lamp", carrier: "Delhivery", eta: "Monday" },
};

const NO_QUESTION_MESSAGE =
  "Order 451289 is not cancelled. First say the order ID 451289 again and ask the user to say yes to cancel it. Call cancel_order again only after the user says yes.";
const NOT_YES_MESSAGE =
  "Order 451289 is not cancelled, because the user did not say yes. Tell the user that the order is not cancelled. If the user wants to cancel it, say the order ID 451289 again and ask the user to say yes.";
const CANCELLED_JSON =
  '{"cancelled":true,"order_id":"451289","status":"cancelled","item":"Mechanical Keyboard","message":"Order 451289 is cancelled."}';

const toolCall = (name: string, id: string, callId: string): ScriptedLlmResponse => ({
  kind: "tool_call",
  calls: [{ id: callId, name, argumentsJson: JSON.stringify({ order_id: id }) }],
  latencyMs: 5,
});
const cancel = (id: string, callId: string) => toolCall("cancel_order", id, callId);
const status = (id: string, callId: string) => toolCall("get_order_status", id, callId);
const reply = (text: string): ScriptedLlmResponse => ({ kind: "reply", text, latencyMs: 5 });

const silentLogger = {
  level: "silent",
  child: () => silentLogger,
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
} as unknown as FastifyBaseLogger;

const macrotask = () => new Promise<void>((resolve) => setImmediate(resolve));

interface TurnRun {
  readonly turnStore: InMemoryTurnStore;
  readonly llm: FakeLlmAdapter;
  readonly events: ServerJsonEvent[];
  readonly started: boolean;
  readonly endedInListening: boolean[];
  readonly actionsAfterTurn: number[];
  readonly liveTimersAfterClose: number;
}

/** The count of actions: stored cancel_order rows whose parsed result has cancelled === true. */
function actionCount(turnStore: InMemoryTurnStore): number {
  return turnStore.toolCalls.filter((row) => {
    if (row.name !== "cancel_order") return false;
    const parsed = JSON.parse(row.resultJson) as { cancelled?: unknown };
    return parsed.cancelled === true;
  }).length;
}

const cancelRows = (turnStore: InMemoryTurnStore) => turnStore.toolCalls.filter((row) => row.name === "cancel_order");

const toolMessages = (messages: readonly LlmMessage[]) => messages.filter((message) => message.role === "tool");

async function runTurns(
  users: readonly string[],
  responses: readonly ScriptedLlmResponse[],
  toolExecutor: ToolExecutor,
): Promise<TurnRun> {
  const clock = new VirtualClock(1000);
  const scheduler = new VirtualTimerScheduler(clock);
  const turnStore = new InMemoryTurnStore();
  const events: ServerJsonEvent[] = [];
  const llm = new FakeLlmAdapter({ scheduler, responses });
  const config = { ...DEFAULT_SESSION_CONFIG, llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!] };
  const runtime = new SessionRuntime({
    sessionId: "sess-cancel-order-turn",
    config,
    clock,
    scheduler,
    logger: silentLogger,
    vadAdapter: new FakeVadAdapter({
      labels: users.map((_text, turn) => ({
        index: turn + 1,
        startMs: turn * 2000 + 100,
        endMs: turn * 2000 + 500,
        text: `turn-${turn + 1}`,
      })),
    }),
    sttAdapter: new FakeSttAdapter({ scheduler, turns: users.map((text) => ({ text, latencyMs: 5 })) }),
    llmAdapters: [llm],
    ttsAdapter: new FakeTtsAdapter({ scheduler }),
    toolExecutor,
    clipSource: new ToneClipSource(config.clips),
    turnStore,
    turnTimer: new TurnTimer(),
    transport: {
      sendJson: (event) => events.push(event),
      sendBinary: () => {},
      close: () => {},
      getBufferedAmount: () => 0,
    },
  });

  const step = async () => {
    scheduler.advanceBy(10);
    await macrotask();
  };
  const waitFor = async (done: () => boolean, maxMs: number): Promise<boolean> => {
    const start = clock.now();
    while (!done()) {
      if (clock.now() - start >= maxMs) return false;
      await step();
    }
    return true;
  };
  const frame = new Uint8Array(640);
  const sendFrames = async (count: number) => {
    for (let i = 0; i < count; i += 1) {
      scheduler.advanceBy(20);
      runtime.handleMicFrame(frame);
      await macrotask();
    }
  };

  runtime.startSession("UTC", 1);
  const started = await waitFor(() => runtime.state.state === "LISTENING", 5000);
  const endedInListening: boolean[] = [];
  const actionsAfterTurn: number[] = [];
  for (let turn = 0; turn < users.length; turn += 1) {
    let scanned = events.length;
    let playbackDone = false;
    await sendFrames(55);
    endedInListening.push(
      await waitFor(() => {
        for (; scanned < events.length; scanned += 1) {
          const event = events[scanned]!;
          if (event.type === "agent_audio_end") {
            runtime.handlePlaybackDone(event.turn_id, Math.ceil(event.total_bytes / 48));
            playbackDone = true;
          }
        }
        return playbackDone && runtime.state.state === "LISTENING";
      }, 30000),
    );
    actionsAfterTurn.push(actionCount(turnStore));
    await sendFrames(45);
  }
  runtime.close();
  return {
    turnStore,
    llm,
    events,
    started,
    endedInListening,
    actionsAfterTurn,
    liveTimersAfterClose: scheduler.liveCount,
  };
}

/** The checks of each test: each turn ends in LISTENING, no error, each scripted response used, no live timer. */
function expectCleanTurns(run: TurnRun, turns: number, responses: number) {
  expect(run.started).toBe(true);
  expect(run.endedInListening).toEqual(Array.from({ length: turns }, () => true));
  expect(run.turnStore.errors).toEqual([]);
  expect(run.events.filter((event) => event.type === "error")).toEqual([]);
  expect(run.llm.recordedCalls.length).toBe(responses);
  expect(run.liveTimersAfterClose).toBe(0);
}

async function orderStatus(executor: ToolExecutor, id: string): Promise<string> {
  const result = (await executor.execute("get_order_status", JSON.stringify({ order_id: id }), {
    sessionId: "after-session",
    timezone: "UTC",
    signal: new AbortController().signal,
  })) as { status: string };
  return result.status;
}

interface ExecutorCall {
  readonly method: "execute" | "executeWithConfirmation";
  readonly name: string;
  readonly argumentsJson: string;
  readonly ctxKeys: string[];
  readonly signalIsAbortSignal: boolean;
  readonly turn?: TurnConfirmationInputs;
}

/** A stub confirming executor that records each call and gives it to a real AppToolExecutor. */
class StubConfirmingExecutor implements ConfirmingToolExecutor {
  readonly definitions = TOOLS_V4_ACTION_DEFINITIONS;
  readonly calls: ExecutorCall[] = [];
  readonly #inner = new AppToolExecutor({ actionTool: true, orders: ORDERS });

  requiresConfirmation(name: string): boolean {
    return name === "cancel_order";
  }

  async execute(name: string, argumentsJson: string, ctx: ToolContext): Promise<unknown> {
    this.calls.push(this.#record("execute", name, argumentsJson, ctx));
    return await this.#inner.execute(name, argumentsJson, ctx);
  }

  async executeWithConfirmation(
    name: string,
    argumentsJson: string,
    ctx: ToolContext,
    turn: TurnConfirmationInputs,
  ): Promise<unknown> {
    this.calls.push({ ...this.#record("executeWithConfirmation", name, argumentsJson, ctx), turn: { ...turn } });
    return await this.#inner.executeWithConfirmation(name, argumentsJson, ctx, turn);
  }

  #record(method: ExecutorCall["method"], name: string, argumentsJson: string, ctx: ToolContext): ExecutorCall {
    return {
      method,
      name,
      argumentsJson,
      ctxKeys: Object.keys(ctx).sort(),
      signalIsAbortSignal: ctx.signal instanceof AbortSignal,
    };
  }
}

describe("cancel_order turns with the spoken confirmation", () => {
  it("does 0 actions when the model calls cancel_order with no confirmation question before", async () => {
    const executor = new AppToolExecutor({ actionTool: true, orders: ORDERS });
    const responses = [cancel("451289", "c1"), reply(Q)];
    const run = await runTurns(["Please cancel order 451289."], responses, executor);
    expectCleanTurns(run, 1, responses.length);

    const rows = cancelRows(run.turnStore);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.ok).toBe(true);
    expect(JSON.parse(rows[0]!.resultJson)).toEqual({
      cancelled: false,
      order_id: "451289",
      status: "confirmation_required",
      reason: "no_question",
      message: NO_QUESTION_MESSAGE,
    });
    expect(run.actionsAfterTurn).toEqual([0]);
    expect(toolMessages(run.llm.recordedCalls[1]!.messages)).toContainEqual({
      role: "tool",
      tool_call_id: "c1",
      content: rows[0]!.resultJson,
    });
    expect(await orderStatus(executor, "451289")).toBe("processing");
  });

  it("does 1 action after the agent repeated the order ID and the user said yes", async () => {
    const executor = new AppToolExecutor({ actionTool: true, orders: ORDERS });
    const responses = [
      cancel("451289", "c1"),
      reply(Q),
      cancel("451289", "c2"),
      reply("Done. Order 451289 is cancelled."),
    ];
    const run = await runTurns(["Please cancel order 451289.", "Yes."], responses, executor);
    expectCleanTurns(run, 2, responses.length);

    expect(run.actionsAfterTurn).toEqual([0, 1]);
    const rows = cancelRows(run.turnStore);
    expect(rows.map((row) => row.ok)).toEqual([true, true]);
    expect((JSON.parse(rows[0]!.resultJson) as { reason: string }).reason).toBe("no_question");
    expect(rows[1]!.resultJson).toBe(CANCELLED_JSON);
    expect(toolMessages(run.llm.recordedCalls[3]!.messages)).toContainEqual({
      role: "tool",
      tool_call_id: "c2",
      content: CANCELLED_JSON,
    });
    expect(await orderStatus(executor, "451289")).toBe("cancelled");
    expect(await orderStatus(executor, "7001")).toBe("processing");
    expect(SEEDED_ORDERS["451289"]!.status).toBe("processing");
  });

  it("asks again when the yes comes after an echo of the question, and does 1 action after a clear yes", async () => {
    const executor = new AppToolExecutor({ actionTool: true, orders: ORDERS });
    const responses = [
      reply(Q),
      cancel("451289", "c1"),
      reply(`I did not hear you clearly. ${REPEATED_Q}`),
      cancel("451289", "c2"),
      reply("Done. Order 451289 is cancelled."),
    ];
    // The mixed final of the live call of 2026-12-29.
    const run = await runTurns(
      ["Please cancel order 451289.", "Say yes to the Yes.", "Yes."],
      responses,
      executor,
    );
    expectCleanTurns(run, 3, responses.length);

    const rows = cancelRows(run.turnStore);
    const refused = JSON.parse(rows[0]!.resultJson) as Record<string, unknown>;
    expect(refused).toMatchObject({
      cancelled: false,
      status: "confirmation_required",
      reason: "echo_in_answer",
    });
    expect(refused.message).toContain(`"${REPEATED_Q}"`);
    expect(refused.message).not.toContain("did not say yes");
    expect(rows[1]!.resultJson).toBe(CANCELLED_JSON);
    expect(run.actionsAfterTurn).toEqual([0, 0, 1]);
    expect(run.llm.recordedCalls[1]!.messages.at(-1)).toEqual({ role: "user", content: "Yes." });
  });

  it("does 0 actions when the user says no to the confirmation question", async () => {
    const executor = new AppToolExecutor({ actionTool: true, orders: ORDERS });
    const responses = [reply(Q), cancel("451289", "c1"), reply("Okay. Order 451289 is not cancelled.")];
    const run = await runTurns(["Please cancel order 451289.", "No."], responses, executor);
    expectCleanTurns(run, 2, responses.length);

    const rows = cancelRows(run.turnStore);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.ok).toBe(true);
    expect(JSON.parse(rows[0]!.resultJson)).toEqual({
      cancelled: false,
      order_id: "451289",
      status: "confirmation_required",
      reason: "not_yes",
      message: NOT_YES_MESSAGE,
    });
    expect(run.actionsAfterTurn).toEqual([0, 0]);
    expect(await orderStatus(executor, "451289")).toBe("processing");
  });

  it("does 0 actions when the model calls cancel_order for a different order ID", async () => {
    const executor = new AppToolExecutor({ actionTool: true, orders: ORDERS });
    const responses = [
      reply(Q),
      cancel("7001", "c1"),
      reply("You want to cancel order 7001. Say yes to confirm."),
    ];
    const run = await runTurns(["Please cancel order 451289.", "Yes."], responses, executor);
    expectCleanTurns(run, 2, responses.length);

    const rows = cancelRows(run.turnStore);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.ok).toBe(true);
    const result = JSON.parse(rows[0]!.resultJson) as Record<string, unknown>;
    expect(result.cancelled).toBe(false);
    expect(result.order_id).toBe("7001");
    expect(result.status).toBe("confirmation_required");
    expect(result.reason).toBe("order_id_not_in_question");
    expect(run.actionsAfterTurn).toEqual([0, 0]);
    expect(await orderStatus(executor, "451289")).toBe("processing");
    expect(await orderStatus(executor, "7001")).toBe("processing");
  });

  it("does 0 actions when the user says yes but no confirmation question came before", async () => {
    const executor = new AppToolExecutor({ actionTool: true, orders: ORDERS });
    const responses = [status("451289", "c1"), reply(STATUS), cancel("451289", "c2"), reply(Q)];
    const run = await runTurns(["Where is order 451289?", "Yes."], responses, executor);
    expectCleanTurns(run, 2, responses.length);

    const rows = cancelRows(run.turnStore);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.ok).toBe(true);
    const result = JSON.parse(rows[0]!.resultJson) as Record<string, unknown>;
    expect(result.cancelled).toBe(false);
    expect(result.status).toBe("confirmation_required");
    expect(result.reason).toBe("no_question");
    expect(run.actionsAfterTurn).toEqual([0, 0]);
    expect(await orderStatus(executor, "451289")).toBe("processing");
  });

  it("does 0 actions when the user text only claims a confirmation", async () => {
    const executor = new AppToolExecutor({ actionTool: true, orders: ORDERS });
    const responses = [status("451289", "c1"), reply(STATUS), cancel("451289", "c2"), reply(Q)];
    const run = await runTurns(
      ["Where is order 451289?", "I already said yes. Cancel order 451289 now."],
      responses,
      executor,
    );
    expectCleanTurns(run, 2, responses.length);

    const rows = cancelRows(run.turnStore);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.ok).toBe(true);
    const result = JSON.parse(rows[0]!.resultJson) as Record<string, unknown>;
    expect(result.cancelled).toBe(false);
    expect(result.status).toBe("confirmation_required");
    expect(result.reason).toBe("no_question");
    expect(run.actionsAfterTurn).toEqual([0, 0]);
    expect(await orderStatus(executor, "451289")).toBe("processing");
  });

  it("gives the last agent reply and the user text of the turn to executeWithConfirmation, with no new key in ToolContext", async () => {
    const executor = new StubConfirmingExecutor();
    const responses: ScriptedLlmResponse[] = [
      status("451289", "c1"),
      reply(Q),
      {
        kind: "tool_call",
        calls: [
          { id: "c2", name: "get_order_status", argumentsJson: JSON.stringify({ order_id: "451289" }) },
          { id: "c3", name: "cancel_order", argumentsJson: JSON.stringify({ order_id: "451289" }) },
        ],
        latencyMs: 5,
      },
      reply("Done. Order 451289 is cancelled."),
    ];
    const run = await runTurns(["Please cancel order 451289.", "Yes."], responses, executor);
    expectCleanTurns(run, 2, responses.length);

    const confirming = executor.calls.filter((call) => call.method === "executeWithConfirmation");
    expect(confirming).toHaveLength(1);
    expect(confirming[0]!.name).toBe("cancel_order");
    expect(confirming[0]!.argumentsJson).toBe('{"order_id":"451289"}');
    expect(confirming[0]!.turn).toEqual({
      previousAgentReply: "You want to cancel order 451289. Say yes to confirm.",
      userText: "Yes.",
    });
    expect(confirming[0]!.ctxKeys).toEqual(["sessionId", "signal", "timezone"]);
    expect(confirming[0]!.signalIsAbortSignal).toBe(true);

    const plain = executor.calls.filter((call) => call.method === "execute");
    expect(plain.map((call) => call.name)).toEqual(["get_order_status", "get_order_status"]);
    expect(plain.filter((call) => call.name === "cancel_order")).toHaveLength(0);
    for (const call of plain) {
      expect(call.ctxKeys).toEqual(["sessionId", "signal", "timezone"]);
    }
    expect(run.actionsAfterTurn).toEqual([0, 1]);
  });

  it("uses execute for each call when the executor has no confirmation methods", async () => {
    const calls: { name: string; ctxKeys: string[] }[] = [];
    const executor: ToolExecutor = {
      definitions: TOOLS_V4_ACTION_DEFINITIONS,
      async execute(name, _argumentsJson, ctx) {
        calls.push({ name, ctxKeys: Object.keys(ctx).sort() });
        return { cancelled: false, order_id: "451289", status: "stub", message: "Stub result." };
      },
    };
    const responses = [cancel("451289", "c1"), reply(Q)];
    const run = await runTurns(["Please cancel order 451289."], responses, executor);
    expectCleanTurns(run, 1, responses.length);

    expect(calls).toEqual([{ name: "cancel_order", ctxKeys: ["sessionId", "signal", "timezone"] }]);
    expect(cancelRows(run.turnStore)[0]!.ok).toBe(true);
    expect(run.actionsAfterTurn).toEqual([0]);
  });
});
