import type { ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { ToneClipSource } from "../../adapters/fakes/clip-source.js";
import { FakeLlmAdapter, type ScriptedLlmResponse } from "../../adapters/fakes/fake-llm.js";
import { FakeSttAdapter } from "../../adapters/fakes/fake-stt.js";
import { FakeTtsAdapter } from "../../adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "../../adapters/fakes/fake-vad.js";
import type { LlmMessage, ToolExecutor } from "../../adapters/types.js";
import { TurnTimer } from "../../metrics/turn-timer.js";
import type { ContextPlacement } from "../../pipeline/prompt.js";
import { DEFAULT_SESSION_CONFIG } from "../../session/config.js";
import { VirtualClock } from "../clock.js";
import { SessionRuntime } from "../session-runtime.js";
import { VirtualTimerScheduler } from "../timers.js";
import { InMemoryTurnStore } from "../turn-store.js";

const TURN_MS = 2000;
const FRAME_MS = 20;
/** The frames from the start of a turn to the end of its speech and of the VAD silence. */
const SPEECH_FRAMES = 55;
const MAX_WAIT_MS = 30_000;

export interface ScriptedCallOptions {
  /** The final user text of each turn. */
  readonly users: readonly string[];
  /** One script for each LLM of the chain. The first LLM is the first model. */
  readonly llms: readonly (readonly ScriptedLlmResponse[])[];
  readonly toolExecutor: ToolExecutor;
  readonly contextPlacement?: ContextPlacement;
  readonly agentErrorClip?: Uint8Array;
}

export interface LogEntry {
  readonly level: string;
  readonly obj: Readonly<Record<string, unknown>>;
  readonly msg: string;
}

export interface ScriptedCall {
  readonly runtime: SessionRuntime;
  readonly llms: readonly FakeLlmAdapter[];
  readonly turnStore: InMemoryTurnStore;
  readonly events: ServerJsonEvent[];
  readonly logs: LogEntry[];
  readonly liveTimers: () => number;
  /** Sends the mic audio of the next turn. The LLM request of the turn starts after this. */
  readonly speak: () => Promise<void>;
  /** Waits for the end of the agent audio, then plays it to the end, or stops it after `interruptAtMs`. */
  readonly listen: (options?: { readonly interruptAtMs?: number }) => Promise<void>;
  /** Gives the clock 10 ms at a time until `done` is true. Throws after 30 s of call time. */
  readonly waitFor: (done: () => boolean) => Promise<void>;
}

const macrotask = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Starts a call with fake adapters and a virtual clock. Each user turn is one speech segment. It
 * needs no key and no network.
 */
export async function startScriptedCall(options: ScriptedCallOptions): Promise<ScriptedCall> {
  const clock = new VirtualClock(1000);
  const scheduler = new VirtualTimerScheduler(clock);
  const turnStore = new InMemoryTurnStore();
  const events: ServerJsonEvent[] = [];
  const logs: LogEntry[] = [];
  const log = (level: string) => (obj: Record<string, unknown>, msg: string) => {
    logs.push({ level, obj, msg });
  };
  const logger = {
    level: "info",
    child: () => logger,
    trace: () => {},
    debug: () => {},
    info: log("info"),
    warn: log("warn"),
    error: log("error"),
    fatal: log("fatal"),
  } as unknown as FastifyBaseLogger;

  const llms = options.llms.map(
    (responses, index) => new FakeLlmAdapter({ scheduler, responses, model: `fake-model-${index}` }),
  );
  const config = {
    ...DEFAULT_SESSION_CONFIG,
    llmModels: llms.map((llm) => ({ ...DEFAULT_SESSION_CONFIG.llmModels[0]!, model: llm.model })),
  };
  const runtime = new SessionRuntime({
    sessionId: "sess-scripted-call",
    config,
    clock,
    scheduler,
    logger,
    vadAdapter: new FakeVadAdapter({
      labels: options.users.map((_text, turn) => ({
        index: turn + 1,
        startMs: turn * TURN_MS + 100,
        endMs: turn * TURN_MS + 500,
        text: `turn-${turn + 1}`,
      })),
    }),
    sttAdapter: new FakeSttAdapter({
      scheduler,
      turns: options.users.map((text) => ({ text, latencyMs: 5 })),
    }),
    llmAdapters: llms,
    ttsAdapter: new FakeTtsAdapter({ scheduler }),
    toolExecutor: options.toolExecutor,
    clipSource: new ToneClipSource(config.clips),
    turnStore,
    turnTimer: new TurnTimer(),
    transport: {
      sendJson: (event) => events.push(event),
      sendBinary: () => {},
      close: () => {},
      getBufferedAmount: () => 0,
    },
    ...(options.contextPlacement !== undefined ? { contextPlacement: options.contextPlacement } : {}),
    ...(options.agentErrorClip !== undefined ? { agentErrorClip: options.agentErrorClip } : {}),
  });

  const waitFor = async (done: () => boolean): Promise<void> => {
    const start = clock.now();
    while (!done()) {
      if (clock.now() - start >= MAX_WAIT_MS) {
        throw new Error(`The call did not get to the expected state. State: ${runtime.state.state}`);
      }
      scheduler.advanceBy(10);
      await macrotask();
    }
  };

  const frame = new Uint8Array(640);
  let sentFrames = 0;
  const sendFramesTo = async (count: number): Promise<void> => {
    for (; sentFrames < count; sentFrames += 1) {
      scheduler.advanceBy(FRAME_MS);
      runtime.handleMicFrame(frame);
      await macrotask();
    }
  };

  let turnsSpoken = 0;
  let playedEvents = 0;
  runtime.startSession("UTC", 1);
  await waitFor(() => runtime.state.state === "LISTENING");

  return {
    runtime,
    llms,
    turnStore,
    events,
    logs,
    liveTimers: () => scheduler.liveCount,
    waitFor,
    speak: async () => {
      const turnStart = (turnsSpoken * TURN_MS) / FRAME_MS;
      await sendFramesTo(turnStart + SPEECH_FRAMES);
      turnsSpoken += 1;
    },
    listen: async ({ interruptAtMs } = {}) => {
      let played = false;
      await waitFor(() => {
        for (; playedEvents < events.length; playedEvents += 1) {
          const event = events[playedEvents]!;
          if (event.type !== "agent_audio_end") {
            continue;
          }
          played = true;
          if (interruptAtMs === undefined) {
            runtime.handlePlaybackDone(event.turn_id, Math.ceil(event.total_bytes / 48));
          } else {
            runtime.handleInterrupt(event.turn_id, interruptAtMs, 50);
          }
        }
        return played && runtime.state.state === "LISTENING";
      });
    },
  };
}

/** The text of the system messages of one LLM request. The context lines are in one of them. */
export function systemTextOf(messages: readonly LlmMessage[]): string {
  return messages
    .filter((message) => message.role === "system")
    .map((message) => message.content ?? "")
    .join("\n");
}

/** The scripted response of one tool call. */
export function scriptedToolCall(
  name: string,
  callId: string,
  args: Readonly<Record<string, unknown>>,
): ScriptedLlmResponse {
  return {
    kind: "tool_call",
    calls: [{ id: callId, name, argumentsJson: JSON.stringify(args) }],
    latencyMs: 5,
  };
}

/** The scripted response of one text reply. */
export function scriptedReply(text: string, latencyMs = 5): ScriptedLlmResponse {
  return { kind: "reply", text, latencyMs };
}
