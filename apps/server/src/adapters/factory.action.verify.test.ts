import { createHash } from "node:crypto";
import type { ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { buildSessionConfigSnapshot } from "../db/turn-store.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import {
  ACTION_TOOL_PROMPT_PARAGRAPH,
  BASE_SYSTEM_PROMPT_V3,
  HELP_SEARCH_PROMPT_PARAGRAPH,
} from "../pipeline/prompt.js";
import { VirtualClock } from "../runtime/clock.js";
import { SessionRuntime } from "../runtime/session-runtime.js";
import { VirtualTimerScheduler } from "../runtime/timers.js";
import { InMemoryTurnStore } from "../runtime/turn-store.js";
import { DEFAULT_SESSION_CONFIG } from "../session/config.js";
import {
  AppToolExecutor,
  TOOLS_V4_ACTION_DEFINITIONS,
  TOOLS_V4_DEFINITIONS,
  TOOLS_V4_HELP_ACTION_DEFINITIONS,
  TOOLS_V4_HELP_DEFINITIONS,
} from "../tools/registry.js";
import { ToneClipSource } from "./fakes/clip-source.js";
import { FakeLlmAdapter, type ScriptedLlmResponse } from "./fakes/fake-llm.js";
import { FakeSttAdapter } from "./fakes/fake-stt.js";
import { FakeTtsAdapter } from "./fakes/fake-tts.js";
import { FakeVadAdapter } from "./fakes/fake-vad.js";
import { prepareAgentAdapters } from "./factory.js";
import type { ToolExecutor } from "./types.js";

// Locked test of the verifier (run 20261225-0820-action, subtask S4). Do not change it.
// "test-key" is a dummy value in an env object. These tests only make the adapters.
// No test gives a Groq adapter to a session, so no test sends a request to a provider.

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const MAIN_TOOLS = "9f1db4ad19f8d114b9da1d633108aba868291487bd9287fd5a5f5679d1d003a7";
const MAIN_FAKE_TOOLS = "0b535c94149b6954b2f3933b217df92259cb47f665953f61780855edef402633";
const MAIN_PROMPT = "f62cd4f86565b735e2bc10c88e4127912fbdcdf7bd2625449135efa820a86d1b";
const HELP_PROMPT = "97982fefd31d4dca6ee8ff8567c9c3c652a7213118b4956ffcae641db6ed7470";
const HELP_TOOLS = "f66d66a355535c57010e8780f2e10bba03e8be3e02c0279a994f25277fa5f6cc";
const ACTION_PROMPT = "f27a68af036f9cfd7e7d3f3e9f00b3b48039dc975e2db3d778671bc51e1303b6";
const ACTION_TOOLS = "dba25fb96075f8781d3e2dc1cb3515839bdce5ec5352d6a2228e04cb277788e0";
const BOTH_PROMPT = "8aa3fa067789dd6f9198d9c2a741c9b7da87e31f64b7ef6168728d3a156a5ff2";
const BOTH_TOOLS = "c040a4ba78b9b01606635f3bd6e8060caf30327bc40892c791d5e6142eef7a53";

const E1 = { LLM_PROVIDER: "groq", GROQ_API_KEY: "test-key", PROMPT_VERSION: "voice-v3.3" } as const;
const E1_DEFAULT_ENVS: readonly Record<string, string | undefined>[] = [
  { ...E1 },
  { ...E1, ACTION_TOOL: "" },
  { ...E1, ACTION_TOOL: "off" },
];
const DEFAULT_ENVS: readonly Record<string, string | undefined>[] = [...E1_DEFAULT_ENVS, {}];
const ACTION_ON = { ...E1, ACTION_TOOL: "on" };
const BOTH_ON = { ...E1, HELP_SEARCH: "on", ACTION_TOOL: "on" };
const HELP_ONLY = { ...E1, HELP_SEARCH: "on" };

const Q = "You want to cancel order 451289. Say yes to confirm.";

interface LogCall {
  readonly level: string;
  readonly fields: unknown;
  readonly message: unknown;
}

function recordingLogger() {
  const calls: LogCall[] = [];
  const record =
    (level: string) =>
    (fields: unknown, message?: unknown): void => {
      calls.push({ level, fields, message });
    };
  const logger = {
    level: "info",
    child: () => logger,
    trace: record("trace"),
    debug: record("debug"),
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
    fatal: record("fatal"),
    silent: () => {},
  } as unknown as FastifyBaseLogger;
  return { logger, calls };
}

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

function build(env: Record<string, string | undefined>, logger?: FastifyBaseLogger) {
  const prepared = prepareAgentAdapters({ env, ...(logger !== undefined ? { logger } : {}) });
  const clock = new VirtualClock(1000);
  const bundle = prepared.createAdapters({
    sessionId: "s-action-verify",
    clock,
    scheduler: new VirtualTimerScheduler(clock),
    config: prepared.sessionConfig,
  });
  return { prepared, bundle };
}

const toolCtx = () => ({ sessionId: "s-action-verify", timezone: "UTC", signal: new AbortController().signal });

const snapshotOf = (env: Record<string, string | undefined>) => {
  const { prepared, bundle } = build(env);
  return buildSessionConfigSnapshot({
    mode: "agent",
    config: prepared.sessionConfig,
    selection: prepared.selection,
    adapters: bundle,
  });
};

const macrotask = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Runs the turns of one call with fake VAD, STT, LLM and TTS. The tool executor and the
 * system prompt are the given ones (from the factory bundle). The harness of the plan step.
 */
async function runCall(
  users: readonly string[],
  responses: readonly ScriptedLlmResponse[],
  toolExecutor: ToolExecutor,
  systemPrompt: string,
) {
  const clock = new VirtualClock(1000);
  const scheduler = new VirtualTimerScheduler(clock);
  const turnStore = new InMemoryTurnStore();
  const events: ServerJsonEvent[] = [];
  const llm = new FakeLlmAdapter({ scheduler, responses });
  const config = { ...DEFAULT_SESSION_CONFIG, llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!] };
  const runtime = new SessionRuntime({
    sessionId: "sess-action-verify",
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
    systemPrompt,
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
  const waitUntil = async (done: () => boolean, maxMs: number): Promise<boolean> => {
    const start = clock.now();
    while (!done()) {
      if (clock.now() - start >= maxMs) return false;
      scheduler.advanceBy(10);
      await macrotask();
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
  const actions = () =>
    turnStore.toolCalls.filter(
      (row) => row.name === "cancel_order" && (JSON.parse(row.resultJson) as { cancelled?: unknown }).cancelled === true,
    ).length;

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
    actionsAfterTurn.push(actions());
    await sendFrames(45);
  }
  runtime.close();
  expect(started).toBe(true);
  expect(ended.every((value) => value)).toBe(true);
  expect(turnStore.errors).toEqual([]);
  expect(events.some((event) => event.type === "error")).toBe(false);
  expect(scheduler.liveCount).toBe(0);
  return { llm, turnStore, actionsAfterTurn };
}

const systemBeforeTime = (llm: FakeLlmAdapter): string => {
  const system = llm.recordedCalls[0]!.messages.find((m) => m.role === "system")?.content ?? "";
  const cut = system.indexOf("\n\nCurrent local time:");
  expect(cut).toBeGreaterThan(0);
  return system.slice(0, cut);
};

async function firstRequestOf(env: Record<string, string | undefined>) {
  const { bundle } = build(env);
  expect(bundle.systemPrompt).toBeDefined();
  const { llm } = await runCall(["Hello there."], [{ kind: "reply", text: "Sure thing.", latencyMs: 5 }], bundle.toolExecutor, bundle.systemPrompt!);
  return { tools: llm.recordedCalls[0]!.tools, systemBeforeTime: systemBeforeTime(llm) };
}

const asApp = (executor: ToolExecutor): AppToolExecutor => {
  expect(executor).toBeInstanceOf(AppToolExecutor);
  return executor as AppToolExecutor;
};

describe("verify S4: the default config stays equal to main", () => {
  it("gives the tool definitions of main for each default env", () => {
    for (const env of E1_DEFAULT_ENVS) {
      const { prepared, bundle } = build(env);
      expect(prepared.actionTool).toBe(false);
      expect(bundle.toolExecutor.definitions).toBe(TOOLS_V4_DEFINITIONS);
      expect(sha256(JSON.stringify(bundle.toolExecutor.definitions))).toBe(MAIN_TOOLS);
    }
    const fake = build({});
    expect(fake.prepared.actionTool).toBe(false);
    expect(sha256(JSON.stringify(fake.bundle.toolExecutor.definitions))).toBe(MAIN_FAKE_TOOLS);
  });

  it("gives the system prompt of main for each default env", () => {
    for (const env of DEFAULT_ENVS) {
      const { prepared, bundle } = build(env);
      expect(sha256(prepared.systemPrompt)).toBe(MAIN_PROMPT);
      expect(sha256(bundle.systemPrompt ?? "")).toBe(MAIN_PROMPT);
      expect(prepared.promptVersion).toBe("voice-v3.3");
    }
  });

  it("gives the first LLM request of main for each default env with a real LLM", async () => {
    for (const env of E1_DEFAULT_ENVS) {
      const { tools, systemBeforeTime: system } = await firstRequestOf(env);
      expect(sha256(JSON.stringify(tools))).toBe(MAIN_TOOLS);
      expect(sha256(system)).toBe(MAIN_PROMPT);
    }
  });

  it("gives the labels of main to the session record and logs no action line", () => {
    for (const env of E1_DEFAULT_ENVS) {
      const snap = snapshotOf(env);
      expect(snap.prompt_version).toBe("voice-v3.3");
      expect(snap.tool_schema_version).toBe("tools-v4");
      const rec = recordingLogger();
      build(env, rec.logger);
      expect(rec.calls.filter((c) => c.message === "action_tool_on" || c.message === "action_tool_needs_real_llm")).toEqual([]);
    }
  });

  it("keeps the help-only config of main, also with ACTION_TOOL off", () => {
    for (const env of [HELP_ONLY, { ...HELP_ONLY, ACTION_TOOL: "off" }]) {
      const { prepared, bundle } = build(env);
      expect(prepared.actionTool).toBe(false);
      expect(prepared.helpSearch).toBe(true);
      expect(sha256(prepared.systemPrompt)).toBe(HELP_PROMPT);
      expect(bundle.toolExecutor.definitions).toBe(TOOLS_V4_HELP_DEFINITIONS);
      expect(sha256(JSON.stringify(bundle.toolExecutor.definitions))).toBe(HELP_TOOLS);
      const rec = recordingLogger();
      build(env, rec.logger);
      const help = rec.calls.filter((c) => c.message === "help_search_on");
      expect(help).toHaveLength(1);
      expect((help[0]!.fields as Record<string, unknown>).tool_schema_version).toBe("tools-v4+help-v1");
    }
  });
});

describe("verify S4: ACTION_TOOL=on with a real LLM", () => {
  it("adds cancel_order and the action paragraph", () => {
    const { prepared, bundle } = build(ACTION_ON);
    expect(prepared.actionTool).toBe(true);
    expect(prepared.helpSearch).toBe(false);
    expect(prepared.systemPrompt).toHaveLength(2038);
    expect(sha256(prepared.systemPrompt)).toBe(ACTION_PROMPT);
    expect(prepared.systemPrompt).toBe(`${BASE_SYSTEM_PROMPT_V3}\n\n${ACTION_TOOL_PROMPT_PARAGRAPH}`);
    expect(prepared.promptVersion).toBe("voice-v3.3+action-v1");
    expect(bundle.systemPrompt).toBe(prepared.systemPrompt);
    expect(bundle.promptVersion).toBe("voice-v3.3+action-v1");
    expect(bundle.toolExecutor.definitions).toBe(TOOLS_V4_ACTION_DEFINITIONS);
    expect(sha256(JSON.stringify(bundle.toolExecutor.definitions))).toBe(ACTION_TOOLS);
  });

  it("gives the action prompt and the 2 tools to the first LLM request", async () => {
    const { tools, systemBeforeTime: system } = await firstRequestOf(ACTION_ON);
    expect(sha256(system)).toBe(ACTION_PROMPT);
    expect(tools.map((t) => t.name)).toEqual(["get_order_status", "cancel_order"]);
  });

  it("gives each call its own executor and its own order data", async () => {
    const { prepared, bundle } = build(ACTION_ON);
    const clock = new VirtualClock(1000);
    const second = prepared.createAdapters({
      sessionId: "s-action-verify-2",
      clock,
      scheduler: new VirtualTimerScheduler(clock),
      config: prepared.sessionConfig,
    });
    expect(second.toolExecutor).not.toBe(bundle.toolExecutor);
    const first = asApp(bundle.toolExecutor);
    const done = (await first.executeWithConfirmation("cancel_order", '{"order_id":"451289"}', toolCtx(), {
      previousAgentReply: Q,
      userText: "Yes.",
    })) as { cancelled: boolean };
    expect(done.cancelled).toBe(true);
    const statusIn = async (executor: ToolExecutor) =>
      ((await executor.execute("get_order_status", '{"order_id":"451289"}', toolCtx())) as { status: string }).status;
    expect(await statusIn(first)).toBe("cancelled");
    expect(await statusIn(second.toolExecutor)).toBe("processing");
  });

  it("cancels 1 time in a full call after the question and a yes, with the executor and prompt of the bundle", async () => {
    const { bundle } = build(ACTION_ON);
    const call = (callId: string): ScriptedLlmResponse => ({
      kind: "tool_call",
      calls: [{ id: callId, name: "cancel_order", argumentsJson: '{"order_id":"451289"}' }],
      latencyMs: 5,
    });
    const responses: ScriptedLlmResponse[] = [
      call("f1"),
      { kind: "reply", text: Q, latencyMs: 5 },
      call("f2"),
      { kind: "reply", text: "Done. Order 451289 is cancelled.", latencyMs: 5 },
    ];
    const { llm, actionsAfterTurn } = await runCall(
      ["Please cancel order 451289.", "Yes."],
      responses,
      bundle.toolExecutor,
      bundle.systemPrompt!,
    );
    expect(actionsAfterTurn).toEqual([0, 1]);
    expect(llm.recordedCalls).toHaveLength(4);
    expect(sha256(systemBeforeTime(llm))).toBe(ACTION_PROMPT);
  });

  it("gives the action labels to the session record and logs action_tool_on 1 time", () => {
    const snap = snapshotOf(ACTION_ON);
    expect(snap.prompt_version).toBe("voice-v3.3+action-v1");
    expect(snap.tool_schema_version).toBe("tools-v4+action-v1");
    const rec = recordingLogger();
    build(ACTION_ON, rec.logger);
    const on = rec.calls.filter((c) => c.message === "action_tool_on");
    expect(on).toHaveLength(1);
    expect(on[0]!.level).toBe("info");
    expect(on[0]!.fields).toEqual({
      tool: "cancel_order",
      prompt_version: "voice-v3.3+action-v1",
      tool_schema_version: "tools-v4+action-v1",
    });
    expect(rec.calls.filter((c) => c.message === "help_search_on")).toHaveLength(0);
    expect(rec.calls.filter((c) => c.message === "action_tool_needs_real_llm")).toHaveLength(0);
  });

  it("makes the adapters with no logger, and throws for a wrong value", () => {
    expect(build(ACTION_ON).prepared.actionTool).toBe(true);
    expect(() => prepareAgentAdapters({ env: { ...E1, ACTION_TOOL: "maybe" } })).toThrow(/ACTION_TOOL/);
    expect(() => prepareAgentAdapters({ env: { ACTION_TOOL: "yes" } })).toThrow(/ACTION_TOOL/);
  });
});

describe("verify S4: ACTION_TOOL=on with the fake LLM", () => {
  it("keeps the default of main and logs 1 warn action_tool_needs_real_llm", () => {
    const rec = recordingLogger();
    const { prepared, bundle } = build({ ACTION_TOOL: "on" }, rec.logger);
    expect(prepared.actionTool).toBe(false);
    expect(prepared.promptVersion).toBe("voice-v3.3");
    expect(sha256(prepared.systemPrompt)).toBe(MAIN_PROMPT);
    expect(sha256(JSON.stringify(bundle.toolExecutor.definitions))).toBe(MAIN_FAKE_TOOLS);
    const warns = rec.calls.filter((c) => c.message === "action_tool_needs_real_llm");
    expect(warns).toHaveLength(1);
    expect(warns[0]!.level).toBe("warn");
    expect(warns[0]!.fields).toEqual({ llm: "fake" });
    expect(rec.calls.filter((c) => c.message === "action_tool_on")).toHaveLength(0);
    expect(build({ ACTION_TOOL: "on" }).prepared.actionTool).toBe(false);
  });
});

describe("verify S4: HELP_SEARCH=on and ACTION_TOOL=on", () => {
  it("has both tools and both paragraphs, help before action", () => {
    const { prepared, bundle } = build(BOTH_ON);
    expect(prepared.helpSearch).toBe(true);
    expect(prepared.actionTool).toBe(true);
    expect(prepared.systemPrompt).toHaveLength(2361);
    expect(sha256(prepared.systemPrompt)).toBe(BOTH_PROMPT);
    expect(prepared.systemPrompt).toBe(
      `${BASE_SYSTEM_PROMPT_V3}\n\n${HELP_SEARCH_PROMPT_PARAGRAPH}\n\n${ACTION_TOOL_PROMPT_PARAGRAPH}`,
    );
    expect(prepared.promptVersion).toBe("voice-v3.3+help-v1+action-v1");
    expect(bundle.toolExecutor.definitions).toBe(TOOLS_V4_HELP_ACTION_DEFINITIONS);
    expect(sha256(JSON.stringify(bundle.toolExecutor.definitions))).toBe(BOTH_TOOLS);
    expect(bundle.toolExecutor.definitions.map((d) => d.name)).toEqual([
      "get_order_status",
      "search_help",
      "cancel_order",
    ]);
  });

  it("gives the prompt of both features and the 3 tools to the first LLM request, and runs both tools", async () => {
    const { tools, systemBeforeTime: system } = await firstRequestOf(BOTH_ON);
    expect(sha256(system)).toBe(BOTH_PROMPT);
    expect(tools.map((t) => t.name)).toEqual(["get_order_status", "search_help", "cancel_order"]);
    const { bundle } = build(BOTH_ON);
    const help = (await bundle.toolExecutor.execute("search_help", '{"query":"refund time"}', toolCtx())) as {
      found: boolean;
      status?: string;
    };
    expect(help.found === true || help.status === "not_found").toBe(true);
    const refused = (await bundle.toolExecutor.execute("cancel_order", '{"order_id":"451289"}', toolCtx())) as {
      status: string;
      cancelled: boolean;
    };
    expect(refused.status).toBe("confirmation_required");
    expect(refused.cancelled).toBe(false);
  });

  it("gives the labels of both features to the session record and to both log lines", () => {
    const snap = snapshotOf(BOTH_ON);
    expect(snap.prompt_version).toBe("voice-v3.3+help-v1+action-v1");
    expect(snap.tool_schema_version).toBe("tools-v4+help-v1+action-v1");
    const rec = recordingLogger();
    build(BOTH_ON, rec.logger);
    const help = rec.calls.filter((c) => c.message === "help_search_on");
    const action = rec.calls.filter((c) => c.message === "action_tool_on");
    expect(help).toHaveLength(1);
    expect(action).toHaveLength(1);
    expect((help[0]!.fields as Record<string, unknown>).tool_schema_version).toBe("tools-v4+help-v1+action-v1");
    expect(action[0]!.fields).toEqual({
      tool: "cancel_order",
      prompt_version: "voice-v3.3+help-v1+action-v1",
      tool_schema_version: "tools-v4+help-v1+action-v1",
    });
  });
});
