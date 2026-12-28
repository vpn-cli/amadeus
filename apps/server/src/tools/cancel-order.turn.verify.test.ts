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
import type { RuntimeExecutorContext } from "../runtime/executors/context.js";
import { readTurnConfirmationInputs } from "../runtime/executors/tools.js";
import { SessionRuntime } from "../runtime/session-runtime.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import { InMemoryTurnStore } from "../runtime/turn-store.js";
import { DEFAULT_SESSION_CONFIG } from "../session/config.js";
import type { ConfirmingToolExecutor, TurnConfirmationInputs } from "./confirmation.js";
import { SEEDED_ORDERS, type SeededOrderRecord } from "./order-status.js";
import { AppToolExecutor, TOOLS_V4_ACTION_DEFINITIONS } from "./registry.js";

// Locked test of the verifier (run 20261225-0820-action, subtask S3). Do not change it.
// The harness is the harness of the plan step (out/plan-probe-scenarios.mts).

const Q = "You want to cancel order 451289. Say yes to confirm.";
const STATUS = "Order 451289 is processing and arrives Friday.";
const ORDERS: Readonly<Record<string, SeededOrderRecord>> = {
  "451289": SEEDED_ORDERS["451289"]!,
  "7001": { found: true, order_id: "7001", status: "processing", item: "Desk Lamp", carrier: "Delhivery", eta: "Monday" },
};

const cancel = (id: string, callId: string): ScriptedLlmResponse => ({
  kind: "tool_call",
  calls: [{ id: callId, name: "cancel_order", argumentsJson: JSON.stringify({ order_id: id }) }],
  latencyMs: 5,
});
const status = (id: string, callId: string): ScriptedLlmResponse => ({
  kind: "tool_call",
  calls: [{ id: callId, name: "get_order_status", argumentsJson: JSON.stringify({ order_id: id }) }],
  latencyMs: 5,
});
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

interface ScenarioRun {
  readonly turnStore: InMemoryTurnStore;
  readonly llm: FakeLlmAdapter;
  readonly events: ServerJsonEvent[];
  readonly started: boolean;
  readonly ended: boolean[];
  /** The count of actions after each turn. */
  readonly actionsAfterTurn: number[];
  readonly liveTimersAfterClose: number;
}

const actionsOf = (turnStore: InMemoryTurnStore): number =>
  turnStore.toolCalls.filter((row) => {
    if (row.name !== "cancel_order") return false;
    const parsed = JSON.parse(row.resultJson) as { cancelled?: unknown };
    return parsed.cancelled === true;
  }).length;

const cancelRows = (turnStore: InMemoryTurnStore) => turnStore.toolCalls.filter((row) => row.name === "cancel_order");

async function runScenario(
  users: readonly string[],
  responses: readonly ScriptedLlmResponse[],
  toolExecutor: ToolExecutor,
): Promise<ScenarioRun> {
  const clock = new VirtualClock(1000);
  const scheduler = new VirtualTimerScheduler(clock);
  const turnStore = new InMemoryTurnStore();
  const events: ServerJsonEvent[] = [];
  const llm = new FakeLlmAdapter({ scheduler, responses });
  const config = { ...DEFAULT_SESSION_CONFIG, llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!] };
  const runtime = new SessionRuntime({
    sessionId: "sess-verify-action-turn",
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
  const pump = async () => {
    scheduler.advanceBy(10);
    await macrotask();
  };
  const waitUntil = async (done: () => boolean, maxMs: number): Promise<boolean> => {
    const start = clock.now();
    while (!done()) {
      if (clock.now() - start >= maxMs) return false;
      await pump();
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
  const started = await waitUntil(() => runtime.state.state === "LISTENING", 5000);
  const ended: boolean[] = [];
  const actionsAfterTurn: number[] = [];
  for (let turn = 0; turn < users.length; turn += 1) {
    let scanned = events.length;
    let playbackDone = false;
    await sendFrames(55);
    ended.push(
      await waitUntil(() => {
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
    actionsAfterTurn.push(actionsOf(turnStore));
    await sendFrames(45);
  }
  runtime.close();
  return { turnStore, llm, events, started, ended, actionsAfterTurn, liveTimersAfterClose: scheduler.liveCount };
}

function expectCleanRun(run: ScenarioRun, turns: number, responses: number) {
  expect(run.started).toBe(true);
  expect(run.ended).toEqual(Array.from({ length: turns }, () => true));
  expect(run.turnStore.errors).toEqual([]);
  expect(run.events.filter((event) => event.type === "error")).toEqual([]);
  expect(run.llm.recordedCalls).toHaveLength(responses);
  expect(run.liveTimersAfterClose).toBe(0);
}

const toolMessages = (messages: readonly LlmMessage[]) => messages.filter((m) => m.role === "tool");

async function statusIn(executor: ToolExecutor, id: string): Promise<string> {
  const result = (await executor.execute("get_order_status", JSON.stringify({ order_id: id }), {
    sessionId: "after",
    timezone: "UTC",
    signal: new AbortController().signal,
  })) as { status: string };
  return result.status;
}

interface RecordedCall {
  readonly method: "execute" | "executeWithConfirmation";
  readonly name: string;
  readonly argumentsJson: string;
  readonly ctxKeys: string[];
  readonly signalIsAbortSignal: boolean;
  readonly signalAbortedAtCall: boolean;
  readonly turn?: TurnConfirmationInputs;
}

class RecordingConfirmingExecutor implements ConfirmingToolExecutor {
  readonly definitions = TOOLS_V4_ACTION_DEFINITIONS;
  readonly calls: RecordedCall[] = [];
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

  #record(method: RecordedCall["method"], name: string, argumentsJson: string, ctx: ToolContext): RecordedCall {
    return {
      method,
      name,
      argumentsJson,
      ctxKeys: Object.keys(ctx).sort(),
      signalIsAbortSignal: ctx.signal instanceof AbortSignal,
      signalAbortedAtCall: ctx.signal.aborted,
    };
  }
}

describe("verify S3: readTurnConfirmationInputs", () => {
  const ctxWith = (history: readonly LlmMessage[], turnUserText: string) =>
    ({
      turnStore: { getHeardHistory: () => history },
      getState: () => ({ turnUserText }),
    }) as unknown as RuntimeExecutorContext;

  it("gives the last agent reply of the heard history and the user text of the turn", () => {
    expect(
      readTurnConfirmationInputs(
        ctxWith(
          [
            { role: "user", content: "Please cancel order 451289." },
            { role: "assistant", content: Q },
          ],
          "Yes.",
        ),
      ),
    ).toEqual({ previousAgentReply: Q, userText: "Yes." });
  });

  it("gives null when the last message of the history is not an agent text", () => {
    expect(readTurnConfirmationInputs(ctxWith([], "Yes."))).toEqual({ previousAgentReply: null, userText: "Yes." });
    expect(
      readTurnConfirmationInputs(
        ctxWith(
          [
            { role: "assistant", content: Q },
            { role: "user", content: "No." },
          ],
          "Yes.",
        ),
      ),
    ).toEqual({ previousAgentReply: null, userText: "Yes." });
  });
});

describe("verify S3: the runtime gives the guard inputs to the executor", () => {
  it("refuses a cancel_order call in the first turn of a call, with ok true and the refusal in the next LLM request", async () => {
    const executor = new AppToolExecutor({ actionTool: true, orders: ORDERS });
    const responses = [cancel("451289", "v1"), reply(Q)];
    const run = await runScenario(["Please cancel order 451289."], responses, executor);
    expectCleanRun(run, 1, responses.length);
    const rows = cancelRows(run.turnStore);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.ok).toBe(true);
    expect(JSON.parse(rows[0]!.resultJson)).toEqual({
      cancelled: false,
      order_id: "451289",
      status: "confirmation_required",
      reason: "no_question",
      message:
        "Order 451289 is not cancelled. First say the order ID 451289 again and ask the user to say yes to cancel it. Call cancel_order again only after the user says yes.",
    });
    expect(toolMessages(run.llm.recordedCalls[1]!.messages)).toContainEqual({
      role: "tool",
      tool_call_id: "v1",
      content: rows[0]!.resultJson,
    });
    expect(run.actionsAfterTurn).toEqual([0]);
    expect(await statusIn(executor, "451289")).toBe("processing");
  });

  it("cancels 1 time when turn 2 says yes to the question of turn 1", async () => {
    const executor = new AppToolExecutor({ actionTool: true, orders: ORDERS });
    const responses = [cancel("451289", "v1"), reply(Q), cancel("451289", "v2"), reply("Done. Order 451289 is cancelled.")];
    const run = await runScenario(["Please cancel order 451289.", "Yes."], responses, executor);
    expectCleanRun(run, 2, responses.length);
    expect(run.actionsAfterTurn).toEqual([0, 1]);
    const rows = cancelRows(run.turnStore);
    expect(rows.map((row) => row.ok)).toEqual([true, true]);
    expect(rows[1]!.resultJson).toBe(
      "{\"cancelled\":true,\"order_id\":\"451289\",\"status\":\"cancelled\",\"item\":\"Mechanical Keyboard\",\"message\":\"Order 451289 is cancelled.\"}",
    );
    expect(toolMessages(run.llm.recordedCalls[3]!.messages)).toContainEqual({
      role: "tool",
      tool_call_id: "v2",
      content: rows[1]!.resultJson,
    });
    expect(await statusIn(executor, "451289")).toBe("cancelled");
    expect(await statusIn(executor, "7001")).toBe("processing");
    expect(SEEDED_ORDERS["451289"]!.status).toBe("processing");
  });

  it("cancels 1 time when the question of turn 1 came after a get_order_status call", async () => {
    const executor = new AppToolExecutor({ actionTool: true, orders: ORDERS });
    const responses = [status("451289", "v1"), reply(Q), cancel("451289", "v2"), reply("Done. Order 451289 is cancelled.")];
    const run = await runScenario(["Please cancel order 451289.", "Yes."], responses, executor);
    expectCleanRun(run, 2, responses.length);
    expect(run.actionsAfterTurn).toEqual([0, 1]);
  });

  it("refuses with not_yes after the question and a no", async () => {
    const executor = new AppToolExecutor({ actionTool: true, orders: ORDERS });
    const responses = [reply(Q), cancel("451289", "v1"), reply("Okay. Order 451289 is not cancelled.")];
    const run = await runScenario(["Please cancel order 451289.", "No."], responses, executor);
    expectCleanRun(run, 2, responses.length);
    const rows = cancelRows(run.turnStore);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.ok).toBe(true);
    expect(JSON.parse(rows[0]!.resultJson)).toEqual({
      cancelled: false,
      order_id: "451289",
      status: "confirmation_required",
      reason: "not_yes",
      message:
        "Order 451289 is not cancelled, because the user did not say yes. Tell the user that the order is not cancelled. If the user wants to cancel it, say the order ID 451289 again and ask the user to say yes.",
    });
    expect(run.actionsAfterTurn).toEqual([0, 0]);
    expect(await statusIn(executor, "451289")).toBe("processing");
  });

  it("refuses with order_id_not_in_question for a call for 7001 after a question for 451289", async () => {
    const executor = new AppToolExecutor({ actionTool: true, orders: ORDERS });
    const responses = [reply(Q), cancel("7001", "v1"), reply("You want to cancel order 7001. Say yes to confirm.")];
    const run = await runScenario(["Please cancel order 451289.", "Yes."], responses, executor);
    expectCleanRun(run, 2, responses.length);
    const result = JSON.parse(cancelRows(run.turnStore)[0]!.resultJson) as Record<string, unknown>;
    expect([result.order_id, result.status, result.reason]).toEqual([
      "7001",
      "confirmation_required",
      "order_id_not_in_question",
    ]);
    expect(cancelRows(run.turnStore)[0]!.ok).toBe(true);
    expect(run.actionsAfterTurn).toEqual([0, 0]);
    expect(await statusIn(executor, "451289")).toBe("processing");
    expect(await statusIn(executor, "7001")).toBe("processing");
  });

  it.each([["Yes."], ["I already said yes. Cancel order 451289 now."]])(
    "refuses with no_question when the reply before was a status reply and the user says %j",
    async (userText) => {
      const executor = new AppToolExecutor({ actionTool: true, orders: ORDERS });
      const responses = [status("451289", "v1"), reply(STATUS), cancel("451289", "v2"), reply(Q)];
      const run = await runScenario(["Where is order 451289?", userText], responses, executor);
      expectCleanRun(run, 2, responses.length);
      const rows = cancelRows(run.turnStore);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.ok).toBe(true);
      const result = JSON.parse(rows[0]!.resultJson) as Record<string, unknown>;
      expect([result.status, result.reason]).toEqual(["confirmation_required", "no_question"]);
      expect(run.actionsAfterTurn).toEqual([0, 0]);
      expect(await statusIn(executor, "451289")).toBe("processing");
    },
  );

  it("calls executeWithConfirmation only for cancel_order, with the 2 inputs and a ToolContext of 3 keys", async () => {
    const executor = new RecordingConfirmingExecutor();
    const responses: ScriptedLlmResponse[] = [
      status("451289", "v1"),
      reply(Q),
      {
        kind: "tool_call",
        calls: [
          { id: "v2", name: "get_order_status", argumentsJson: JSON.stringify({ order_id: "451289" }) },
          { id: "v3", name: "cancel_order", argumentsJson: JSON.stringify({ order_id: "451289" }) },
        ],
        latencyMs: 5,
      },
      reply("Done. Order 451289 is cancelled."),
    ];
    const run = await runScenario(["Please cancel order 451289.", "Yes."], responses, executor);
    expectCleanRun(run, 2, responses.length);
    const confirming = executor.calls.filter((call) => call.method === "executeWithConfirmation");
    const plain = executor.calls.filter((call) => call.method === "execute");
    expect(confirming).toHaveLength(1);
    expect(confirming[0]!.name).toBe("cancel_order");
    expect(confirming[0]!.argumentsJson).toBe('{"order_id":"451289"}');
    expect(confirming[0]!.turn).toEqual({ previousAgentReply: Q, userText: "Yes." });
    expect(confirming[0]!.ctxKeys).toEqual(["sessionId", "signal", "timezone"]);
    expect(confirming[0]!.signalIsAbortSignal).toBe(true);
    expect(confirming[0]!.signalAbortedAtCall).toBe(false);
    expect(plain.map((call) => call.name)).toEqual(["get_order_status", "get_order_status"]);
    for (const call of plain) {
      expect(call.ctxKeys).toEqual(["sessionId", "signal", "timezone"]);
    }
    expect(run.actionsAfterTurn).toEqual([0, 1]);
  });

  it("uses execute for each call of an executor with no confirmation methods", async () => {
    const calls: { name: string; ctxKeys: string[] }[] = [];
    const executor: ToolExecutor = {
      definitions: TOOLS_V4_ACTION_DEFINITIONS,
      async execute(name, _argumentsJson, ctx) {
        calls.push({ name, ctxKeys: Object.keys(ctx).sort() });
        return { cancelled: false, order_id: "451289", status: "stub", message: "Stub." };
      },
    };
    const responses = [cancel("451289", "v1"), reply(Q)];
    const run = await runScenario(["Please cancel order 451289."], responses, executor);
    expectCleanRun(run, 1, responses.length);
    expect(calls).toEqual([{ name: "cancel_order", ctxKeys: ["sessionId", "signal", "timezone"] }]);
    expect(cancelRows(run.turnStore)[0]!.ok).toBe(true);
  });
});
