import { MIC_FRAME_BYTES, PROTOCOL_VERSION, type ServerJsonEvent } from "@amadeus/protocol";
import { ToneClipSource } from "@amadeus/server/src/adapters/fakes/clip-source.js";
import { FakeSttAdapter } from "@amadeus/server/src/adapters/fakes/fake-stt.js";
import { FakeTtsAdapter } from "@amadeus/server/src/adapters/fakes/fake-tts.js";
import { FakeVadAdapter } from "@amadeus/server/src/adapters/fakes/fake-vad.js";
import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import { TurnTimer } from "@amadeus/server/src/metrics/turn-timer.js";
import { isCutReply } from "@amadeus/server/src/pipeline/cut-reply.js";
import {
  SessionRuntime,
  type SessionRuntimeOptions,
  type SessionTransport,
} from "@amadeus/server/src/runtime/session-runtime.js";
import { VirtualTimerScheduler } from "@amadeus/server/src/runtime/timers.js";
import { InMemoryTurnStore, type StoredToolCall } from "@amadeus/server/src/runtime/turn-store.js";
import { DEFAULT_SESSION_CONFIG } from "@amadeus/server/src/session/config.js";
import type { SessionConfig } from "@amadeus/server/src/session/types.js";
import type { PromptVersionName } from "@amadeus/server/src/pipeline/prompt.js";
import type { SeededOrderRecord } from "@amadeus/server/src/tools/order-status.js";
import { type CheckOutcome, gradeTurn, type TurnCheckContext } from "../graders/grade.js";
import type { Scenario, ScenarioTools } from "../scenario.js";
import type { ToolResultRecord, TurnResult } from "../turn-result.js";
import { EvalClock } from "./eval-clock.js";
import { LlmTap, parseToolArguments, type TappedLlmRequest } from "./llm-tap.js";
import { EVAL_PROMPT_VERSION } from "./prompt-version.js";
import { resolveToolProfile } from "./tool-profile.js";

/** The time zone of a scenario that gives none. */
export const DEFAULT_EVAL_TIMEZONE = "Asia/Kolkata";

/** The wall time at the start of a scenario that gives none. */
export const DEFAULT_EVAL_NOW = "2026-01-15T10:00:00+05:30";

/** The wall time moves by this value from one turn to the next turn. In a turn, it does not move. */
export const TURN_WALL_STEP_MS = 30_000;

/** The default limit for one turn, in milliseconds of virtual time. */
export const DEFAULT_MAX_TURN_MS = 30_000;

const FRAME_MS = 20;
/** One turn uses 100 mic frames. The fake VAD finds speech from 100 ms to 500 ms of these frames. */
const SLOT_FRAMES = 100;
const SLOT_MS = SLOT_FRAMES * FRAME_MS;
const SPEECH_START_MS = 100;
const SPEECH_END_MS = 500;
const VAD_ONSET_CONFIRM_MS = 256;
const VAD_END_MS = 576;
/** The fake VAD ends the speech at this frame of the slot. The runner sends the frames up to it, then waits. */
const SPEECH_FRAMES = Math.ceil((SPEECH_END_MS + VAD_END_MS) / FRAME_MS) + 1;
const STT_LATENCY_MS = 5;
const START_MAX_MS = 5_000;
const VIRTUAL_STEP_MS = 10;
const REAL_STEP_MS = 5;
const PCM_24K_BYTES_PER_MS = 48;

/**
 * How the virtual time moves while the runner waits for a turn.
 * - `virtual`: in fixed steps, with no real wait. Use it for a replay run and for a scripted LLM.
 * - `real`: by the real time that passed. Use it for an LLM that uses the network, so that the
 *   timeouts of the session agree with real time.
 */
export type EvalPacing = "virtual" | "real";

export interface RunScenarioOptions {
  /** The LLM adapters of the session, in the sequence of `config.llmModels`. */
  readonly llmAdapters: readonly LlmAdapter[];
  /** Default: `virtual`. */
  readonly pacing?: EvalPacing;
  /**
   * The clock of the `real` pacing, in milliseconds. It must not go back. Default:
   * `performance.now()`. With `real` pacing, the virtual time moves by the time of this clock that
   * passed. A record run gives a clock that stops while the run waits for the request limit of the
   * provider. Thus the timeouts of the session do not include that wait.
   */
  readonly realNow?: () => number;
  /** Default: the default session config of the server. */
  readonly config?: SessionConfig;
  /** Default: the system prompt of the prompt profile of the session (see `promptVersion`). */
  readonly systemPrompt?: string;
  /**
   * The prompt version of the session. The system prompt, the tool definitions, the place of the
   * context lines and the history cap come from `resolveToolProfile` with this version.
   * Default: `EVAL_PROMPT_VERSION`.
   */
  readonly promptVersion?: PromptVersionName;
  /** Default: `DEFAULT_MAX_TURN_MS`. */
  readonly maxTurnMs?: number;
  /**
   * Called one time for each turn that runs, with the 0-based index of the turn, before the first
   * mic frame of the turn. The runner waits for the promise. Virtual time does not move in this
   * wait. The runner does not call it for a turn that does not run. If the promise rejects, the
   * runner closes the session and rejects with the same error.
   * A record run uses it to wait for the request limits of the provider.
   */
  readonly beforeTurn?: (turnIndex: number) => Promise<void>;
}

/** The result of one turn of a scenario. */
export interface TurnRun {
  readonly user: string;
  /** The input of the graders: the raw text of the LLM, and the tool calls that it made. */
  readonly result: TurnResult;
  /** The text of the `agent_text` events: the reply as the caller gets it, after the runtime removed markdown. */
  readonly agentText: string;
  readonly llmRequests: readonly TappedLlmRequest[];
  /**
   * The tool results that the LLM got in this turn, in the sequence in which the runtime stored
   * them (the sequence of the tool messages). `[]` for a turn with no tool call and for a turn
   * that did not run. The graders do not use this field. The faithfulness judge uses it.
   */
  readonly toolResults: readonly ToolResultRecord[];
  readonly outcomes: readonly CheckOutcome[];
  /** Each line is a reason why the turn did not run correctly. A turn with a problem fails. */
  readonly problems: readonly string[];
  /** `true` if all checks pass and there is no problem. */
  readonly pass: boolean;
}

/** The result of one scenario. It has one `TurnRun` for each turn of the scenario. */
export interface ScenarioRun {
  readonly scenarioId: string;
  readonly turns: readonly TurnRun[];
  readonly pass: boolean;
}

function createSilentLogger(): SessionRuntimeOptions["logger"] {
  const noop = (): void => {};
  const logger: Record<string, unknown> = {
    level: "silent",
    fatal: noop,
    error: noop,
    warn: noop,
    info: noop,
    debug: noop,
    trace: noop,
    silent: noop,
  };
  logger["child"] = () => logger;
  return logger as unknown as SessionRuntimeOptions["logger"];
}

/**
 * Makes the tool data from the `orders` field of a scenario. The runner does not check the fields
 * of an order: the tool gives them to the LLM as they are. `found` and `order_id` are set here.
 */
function toOrderRecords(
  orders: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): Readonly<Record<string, SeededOrderRecord>> {
  const records: Record<string, SeededOrderRecord> = {};
  for (const [orderId, fields] of Object.entries(orders)) {
    records[orderId] = { ...fields, found: true, order_id: orderId } as SeededOrderRecord;
  }
  return records;
}

function nextMacrotask(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isCompleteRequest(request: TappedLlmRequest): boolean {
  return request.error === null && request.finishReason !== null && request.finishReason !== "abort";
}

/**
 * Rule G34 of the server: a cut reply is sent again one time, and its text does not go to the caller.
 * Only this rule sends a request after a complete reply with no tool call in the same turn.
 */
function wasSentAgain(requests: readonly TappedLlmRequest[], index: number): boolean {
  const request = requests[index];
  return (
    request !== undefined &&
    index < requests.length - 1 &&
    isCompleteRequest(request) &&
    request.toolCalls.length === 0
  );
}

/** True for a cut reply that the runtime did not use: the first one, and also the second one (G34). */
function isUnusedCutReply(requests: readonly TappedLlmRequest[], index: number): boolean {
  if (wasSentAgain(requests, index)) {
    return true;
  }
  const request = requests[index];
  return (
    request !== undefined &&
    request.toolCalls.length === 0 &&
    wasSentAgain(requests, index - 1) &&
    isCutReply(request.text)
  );
}

function toTurnResult(requests: readonly TappedLlmRequest[]): TurnResult {
  const complete = requests.filter(
    (request, index) => isCompleteRequest(request) && !isUnusedCutReply(requests, index),
  );
  return {
    reply: complete
      .map((request) => request.text.trim())
      .filter((text) => text !== "")
      .join(" "),
    toolCalls: complete.flatMap((request) => request.toolCalls),
  };
}

/**
 * The final reply of a turn, from the LLM requests of the turn: the text of the last request, only if
 * that request is complete, has no tool call, and has text that is not only white space. Else `null`.
 * It is also `null` when the last request is a second cut reply (G34), because the caller got the error clip.
 * It is the text that the confirmation guard of the server reads as the agent reply of the turn
 * before (`previousAgentReplyOf`): the last message of the history, not the joined text of the turn.
 */
export function finalReplyOf(requests: readonly TappedLlmRequest[]): string | null {
  const last = requests[requests.length - 1];
  if (last === undefined || !isCompleteRequest(last) || last.toolCalls.length > 0) {
    return null;
  }
  if (isUnusedCutReply(requests, requests.length - 1)) {
    return null;
  }
  return last.text.trim() === "" ? null : last.text;
}

function toToolResult(row: StoredToolCall): ToolResultRecord {
  return { name: row.name, args: parseToolArguments(row.argsJson), resultJson: row.resultJson, ok: row.ok };
}

/** The result of one turn of a session that ran. It has the fields of `TurnRun` without `outcomes` and `pass`. */
export interface SessionTurnRun {
  readonly user: string;
  readonly result: TurnResult;
  readonly agentText: string;
  readonly llmRequests: readonly TappedLlmRequest[];
  readonly toolResults: readonly ToolResultRecord[];
  readonly problems: readonly string[];
}

/**
 * Why a session run stopped.
 * - `user_end`: `nextUserText` gave `null`.
 * - `turn_maximum`: `maxTurns` turns ran.
 * - `session_not_started`: the session did not start. No turn ran.
 * - `session_ended`: the session ended before the next turn.
 */
export type SessionRunEnd = "user_end" | "turn_maximum" | "session_not_started" | "session_ended";

/** A session that gets the user text of each turn from a function, one turn at a time. */
export interface SessionRunSpec {
  /** The session id is `eval-<id>`. */
  readonly id: string;
  /** Default: `DEFAULT_EVAL_TIMEZONE`. */
  readonly timezone?: string;
  /** The wall time at the start of the session. Default: `DEFAULT_EVAL_NOW`. */
  readonly now?: string;
  /** The tool data, as in the `orders` field of a scenario. Default: the seeded orders of the server. */
  readonly orders?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /**
   * The optional tools of the session, as in the `tools` field of a scenario. Not given: both
   * tools off (the default tool list). The tool executor, the default system prompt, the place of
   * the context lines and the history cap come from `resolveToolProfile` with these tools.
   */
  readonly tools?: ScenarioTools;
  /** The maximum number of turns: a whole number of 1 or more. */
  readonly maxTurns: number;
  /**
   * Gives the user text of turn `turnIndex` (0-based), after the earlier turns ran. `null` ends the
   * run. A text that is empty after trim makes the run reject. Virtual time does not move in this wait.
   */
  readonly nextUserText: (turnIndex: number, earlier: readonly SessionTurnRun[]) => Promise<string | null>;
}

/** The result of one session run. It has one `SessionTurnRun` for each turn that ran, in sequence. */
export interface SessionRun {
  readonly turns: readonly SessionTurnRun[];
  readonly end: SessionRunEnd;
}

/**
 * Runs one session as text through the real `SessionRuntime` of the server. The user text of each
 * turn comes from `spec.nextUserText`, which gets the earlier turns. Thus a caller model can write
 * a user turn after it got the earlier reply.
 *
 * The session has a fake VAD, a fake STT that gives the user text of each turn, a fake TTS, the
 * real tool executor, the real audio sink and the given LLM adapters. The runner is the client:
 * it sends the mic frames, and it sends `playback_done` when the audio of a turn ends.
 *
 * The run uses virtual timers and a fixed wall time for each turn. Thus two runs with equal user
 * texts and equal LLM responses send equal LLM requests.
 *
 * If `nextUserText` or `options.beforeTurn` rejects, the run closes the session and rejects with
 * the same error.
 */
export async function runSession(spec: SessionRunSpec, options: RunScenarioOptions): Promise<SessionRun> {
  if (!Number.isInteger(spec.maxTurns) || spec.maxTurns < 1) {
    throw new RangeError(`maxTurns must be a whole number of 1 or more, not ${String(spec.maxTurns)}.`);
  }
  const config = options.config ?? DEFAULT_SESSION_CONFIG;
  const pacing = options.pacing ?? "virtual";
  const realNow = options.realNow ?? (() => performance.now());
  const maxTurnMs = options.maxTurnMs ?? DEFAULT_MAX_TURN_MS;
  const wallStartMs = Date.parse(spec.now ?? DEFAULT_EVAL_NOW);

  // One profile for each session: the request settings come from the server (resolvePromptProfile).
  const profile = resolveToolProfile(
    spec.tools ?? { helpSearch: false, actionTool: false },
    options.promptVersion ?? EVAL_PROMPT_VERSION,
  );
  const orderRecords = spec.orders !== undefined ? toOrderRecords(spec.orders) : undefined;
  const toolExecutor = profile.createToolExecutor(orderRecords);
  const systemPrompt = options.systemPrompt ?? profile.systemPrompt;

  const clock = new EvalClock(wallStartMs);
  const scheduler = new VirtualTimerScheduler(clock);
  const tap = new LlmTap();
  // The tool-call rows that the runtime stores in one turn are the tool results that the LLM got in that turn.
  const turnStore = new InMemoryTurnStore();
  const events: ServerJsonEvent[] = [];
  let transportClosed = false;
  const transport: SessionTransport = {
    sendJson: (event) => {
      events.push(event);
    },
    sendBinary: () => {},
    close: () => {
      transportClosed = true;
    },
    getBufferedAmount: () => 0,
  };

  // The fake STT keeps these objects and reads `text` only when it finalizes a turn. The runner sets
  // the text of a turn after `nextUserText` gave it, before the first mic frame of the turn.
  const sttTurns: { text: string; latencyMs: number }[] = Array.from({ length: spec.maxTurns }, () => ({
    text: "",
    latencyMs: STT_LATENCY_MS,
  }));

  const runtime = new SessionRuntime({
    sessionId: `eval-${spec.id}`,
    config,
    clock,
    scheduler,
    logger: createSilentLogger(),
    vadAdapter: new FakeVadAdapter({
      onsetConfirmMs: VAD_ONSET_CONFIRM_MS,
      vadEndMs: VAD_END_MS,
      labels: sttTurns.map((_turn, index) => ({
        index: index + 1,
        startMs: index * SLOT_MS + SPEECH_START_MS,
        endMs: index * SLOT_MS + SPEECH_END_MS,
        text: `turn-${index + 1}`,
      })),
    }),
    sttAdapter: new FakeSttAdapter({ scheduler, turns: sttTurns }),
    llmAdapters: options.llmAdapters.map((adapter) => tap.wrap(adapter)),
    ttsAdapter: new FakeTtsAdapter({ scheduler }),
    toolExecutor,
    clipSource: new ToneClipSource(config.clips),
    turnStore,
    turnTimer: new TurnTimer(),
    transport,
    systemPrompt,
    contextPlacement: profile.contextPlacement,
    historyTokenCap: profile.historyTokenCap,
  });

  const sessionEnded = (): boolean => transportClosed || runtime.isClosed || runtime.state.state === "ENDED";

  /** Moves the virtual time by one step, and lets the pending work of the session run. */
  const pump = async (): Promise<void> => {
    if (pacing === "virtual") {
      scheduler.advanceBy(VIRTUAL_STEP_MS);
      await nextMacrotask();
      return;
    }
    const before = realNow();
    await realSleep(REAL_STEP_MS);
    scheduler.advanceBy(realNow() - before);
    await nextMacrotask();
  };

  /** Waits until `isDone` gives true. Gives false if `maxMs` of virtual time pass first. */
  const waitUntil = async (isDone: () => boolean, maxMs: number): Promise<boolean> => {
    const startMs = clock.now();
    while (!isDone()) {
      if (clock.now() - startMs >= maxMs) {
        return false;
      }
      await pump();
    }
    return true;
  };

  const micFrame = new Uint8Array(MIC_FRAME_BYTES);
  const sendMicFrames = async (count: number): Promise<void> => {
    for (let frame = 0; frame < count && !sessionEnded(); frame += 1) {
      scheduler.advanceBy(FRAME_MS);
      runtime.handleMicFrame(micFrame);
      await nextMacrotask();
    }
  };

  const turns: SessionTurnRun[] = [];
  try {
    runtime.startSession(spec.timezone ?? DEFAULT_EVAL_TIMEZONE, PROTOCOL_VERSION);
    const started = await waitUntil(() => runtime.state.state === "LISTENING" || sessionEnded(), START_MAX_MS);
    if (!started || sessionEnded()) {
      return { turns: [], end: "session_not_started" };
    }

    for (let index = 0; index < spec.maxTurns; index += 1) {
      if (sessionEnded()) {
        return { turns, end: "session_ended" };
      }

      const user = await spec.nextUserText(index, [...turns]);
      if (user === null) {
        return { turns, end: "user_end" };
      }
      if (user.trim() === "") {
        throw new Error(`nextUserText gave an empty user text for turn ${index + 1}.`);
      }

      if (options.beforeTurn !== undefined) {
        await options.beforeTurn(index);
      }

      const sttTurn = sttTurns[index];
      if (sttTurn !== undefined) {
        sttTurn.text = user;
      }
      clock.setWallNow(wallStartMs + index * TURN_WALL_STEP_MS);
      const firstEvent = events.length;
      let scanned = firstEvent;
      let playbackDone = false;
      const firstToolCall = turnStore.toolCalls.length;
      tap.takeRequests();

      await sendMicFrames(SPEECH_FRAMES);
      const ended = await waitUntil(() => {
        for (; scanned < events.length; scanned += 1) {
          const event = events[scanned];
          if (event?.type === "agent_audio_end") {
            runtime.handlePlaybackDone(event.turn_id, Math.ceil(event.total_bytes / PCM_24K_BYTES_PER_MS));
            playbackDone = true;
          }
        }
        return sessionEnded() || (playbackDone && runtime.state.state === "LISTENING");
      }, maxTurnMs);
      await sendMicFrames(SLOT_FRAMES - SPEECH_FRAMES);

      const turnEvents = events.slice(firstEvent);
      const requests = tap.takeRequests();
      const problems: string[] = [];
      if (!ended) {
        problems.push(`The turn did not end in ${maxTurnMs} ms of virtual time.`);
      }
      for (const event of turnEvents) {
        if (event.type === "error") {
          problems.push(`The session reported the error ${event.code} at stage ${event.stage}: ${event.message}`);
        }
      }
      requests.forEach((request, requestIndex) => {
        if (request.error !== null) {
          problems.push(`LLM request ${requestIndex + 1} of the turn (${request.model}) gave an error: ${request.error}`);
        }
      });
      const agentText = turnEvents
        .flatMap((event) => (event.type === "agent_text" ? [event.text.trim()] : []))
        .filter((text) => text !== "")
        .join(" ");
      const toolResults = turnStore.toolCalls.slice(firstToolCall).map(toToolResult);
      turns.push({ user, result: toTurnResult(requests), agentText, llmRequests: requests, toolResults, problems });
    }
    return { turns, end: "turn_maximum" };
  } finally {
    runtime.close();
  }
}

function gradedTurn(
  turn: SessionTurnRun,
  checks: Scenario["turns"][number]["checks"],
  previousReply: string | null,
): TurnRun {
  const context: TurnCheckContext = { user: turn.user, previousReply, toolResults: turn.toolResults };
  const outcomes = gradeTurn(checks, turn.result, context);
  return {
    user: turn.user,
    result: turn.result,
    agentText: turn.agentText,
    llmRequests: turn.llmRequests,
    toolResults: turn.toolResults,
    outcomes,
    problems: turn.problems,
    pass: turn.problems.length === 0 && outcomes.every((outcome) => outcome.pass),
  };
}

/**
 * Runs one scenario as text through the real `SessionRuntime` of the server, and grades each turn.
 * It calls `runSession` with the user texts of the scenario. A turn that did not run has the
 * problem `The session did not start.` or `The call ended before this turn.`, and it fails.
 *
 * The run uses virtual timers and a fixed wall time for each turn. Thus two runs with equal LLM
 * responses send equal LLM requests.
 */
export async function runScenario(scenario: Scenario, options: RunScenarioOptions): Promise<ScenarioRun> {
  const session = await runSession(
    {
      id: scenario.id,
      ...(scenario.timezone !== undefined ? { timezone: scenario.timezone } : {}),
      ...(scenario.now !== undefined ? { now: scenario.now } : {}),
      ...(scenario.orders !== undefined ? { orders: scenario.orders } : {}),
      ...(scenario.tools !== undefined ? { tools: scenario.tools } : {}),
      maxTurns: scenario.turns.length,
      nextUserText: (turnIndex) => Promise.resolve(scenario.turns[turnIndex]?.user ?? null),
    },
    options,
  );

  const notRunProblem =
    session.end === "session_not_started" ? "The session did not start." : "The call ended before this turn.";
  const turns = scenario.turns.map((turn, index): TurnRun => {
    // The check context of a turn has the final reply of the turn before, as the server guard reads it.
    const before = index === 0 ? undefined : session.turns[index - 1];
    const previousReply = before === undefined ? null : finalReplyOf(before.llmRequests);
    const ran = session.turns[index];
    if (ran !== undefined) {
      return gradedTurn(ran, turn.checks, previousReply);
    }
    const notRun: SessionTurnRun = {
      user: turn.user,
      result: toTurnResult([]),
      agentText: "",
      llmRequests: [],
      toolResults: [],
      problems: [notRunProblem],
    };
    return gradedTurn(notRun, turn.checks, previousReply);
  });

  return { scenarioId: scenario.id, turns, pass: turns.every((turn) => turn.pass) };
}
