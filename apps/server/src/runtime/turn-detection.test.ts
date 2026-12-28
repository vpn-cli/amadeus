import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ServerJsonEvent } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToneClipSource } from "../adapters/fakes/clip-source.js";
import { FakeLlmAdapter } from "../adapters/fakes/fake-llm.js";
import { createFakeSmartTurnWorkers } from "../adapters/fakes/fake-smart-turn-worker.js";
import { FakeSttAdapter } from "../adapters/fakes/fake-stt.js";
import { FakeToolExecutor } from "../adapters/fakes/fake-tools.js";
import {
  FakeTurnDetectorAdapter,
  type ScriptedTurnScore,
} from "../adapters/fakes/fake-turn-detector.js";
import { FakeTtsAdapter } from "../adapters/fakes/fake-tts.js";
import { turnDetectorError } from "../adapters/turn-detector/errors.js";
import { SmartTurnWorkerHost } from "../adapters/turn-detector/smart-turn-host.js";
import { SmartTurnTurnDetectorAdapter } from "../adapters/turn-detector/smart-turn.js";
import {
  AdapterError,
  type TurnDetectorAdapter,
  type TurnDetectorSession,
  type VadAdapter,
  type VadSegmenterAdapter,
  type VadSession,
} from "../adapters/types.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import { DEFAULT_SESSION_CONFIG } from "../session/config.js";
import { NO_TURN_SCORE, PolicyVadSegmenter } from "../vad/policy-segmenter.js";
import {
  DEFAULT_TURN_POLICY_CONFIG,
  type TurnPolicyConfig,
} from "../vad/turn-policy.js";
import { VirtualClock } from "./clock.js";
import { SessionRuntime, type SessionTransport } from "./session-runtime.js";
import { VirtualTimerScheduler } from "./timers.js";
import { InMemoryTurnStore } from "./turn-store.js";

// The end-of-turn policy in the runtime (run 20261226-1012-turnrt, subtask S4).
// The real SessionRuntime with a virtual clock, fake adapters, a fake turn
// detector and an inline VAD session with scripted probabilities.

/** Policy P: a complete score waits 256 ms, an incomplete score waits 1024 ms. */
const POLICY_P: TurnPolicyConfig = {
  endSilenceMs: 550,
  completeThreshold: 0.7,
  completeSilenceMs: 256,
  incompleteThreshold: 0.3,
  incompleteSilenceMs: 1024,
};

function repeat<T>(value: T, count: number): T[] {
  return Array.from({ length: count }, () => value);
}

/** Script S: 5 x 0, 20 x 0.9, then 0. */
const SCRIPT_S: readonly number[] = [...repeat(0, 5), ...repeat(0.9, 20)];
/** Script R: 5 x 0, 20 x 0.9, 25 x 0, 10 x 0.9, then 0. */
const SCRIPT_R: readonly number[] = [
  ...repeat(0, 5),
  ...repeat(0.9, 20),
  ...repeat(0, 25),
  ...repeat(0.9, 10),
];

/** The frames (20 ms each) that the test sends for one user turn of script S or R. */
const TURN_FRAMES = 130;

interface LogLine {
  readonly level: string;
  readonly msg: string;
  readonly obj: unknown;
}

function createTestLogger(lines: LogLine[]): FastifyBaseLogger {
  const noop = (): void => {};
  const capture =
    (level: string) =>
    (obj: unknown, msg?: string): void => {
      lines.push({ level, msg: msg ?? "", obj });
    };
  const make = (): FastifyBaseLogger =>
    ({
      level: "debug",
      debug: noop,
      info: capture("info"),
      warn: capture("warn"),
      error: capture("error"),
      fatal: noop,
      trace: noop,
      silent: noop,
      child: () => make(),
    }) as unknown as FastifyBaseLogger;
  return make();
}

async function flushMicrotasks(rounds = 30): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

async function advanceVirtual(
  scheduler: VirtualTimerScheduler,
  totalMs: number,
  stepMs = 10,
): Promise<void> {
  let remaining = totalMs;
  while (remaining > 0) {
    const step = Math.min(stepMs, remaining);
    scheduler.advanceBy(step);
    await flushMicrotasks();
    remaining -= step;
  }
  await flushMicrotasks();
}

/**
 * An inline VadAdapter. Its VadSession gives the next value of the queue for
 * each probability call, then 0. The test can add values to the queue.
 */
interface ScriptedVad {
  readonly adapter: VadAdapter;
  readonly queue: number[];
  readonly openCount: () => number;
  readonly closeCount: () => number;
}

function scriptedVad(script: readonly number[]): ScriptedVad {
  const queue = [...script];
  let opens = 0;
  let closes = 0;
  const adapter: VadAdapter = {
    name: "scripted-vad",
    open: async (): Promise<VadSession> => {
      opens += 1;
      return {
        probability: (window512: Float32Array): Promise<number> => {
          expect(window512).toHaveLength(512);
          return Promise.resolve(queue.shift() ?? 0);
        },
        reset: (): void => {},
        close: async (): Promise<void> => {
          closes += 1;
        },
      };
    },
  };
  return {
    adapter,
    queue,
    openCount: () => opens,
    closeCount: () => closes,
  };
}

/** options.vadAdapter with turnDetection: the runtime must not open it. */
const THROWING_VAD_ADAPTER: VadSegmenterAdapter = {
  name: "unused-vad",
  open: () => {
    throw new Error("options.vadAdapter must not open with turnDetection");
  },
};

interface HarnessOptions {
  /** Script of the VAD probabilities. */
  readonly script: readonly number[];
  /** Makes the detector. Not set: the runtime gets no turnDetection option. */
  readonly detector?: (scheduler: VirtualTimerScheduler) => TurnDetectorAdapter;
  readonly policy?: TurnPolicyConfig;
  readonly scoreTimeoutMs?: number;
  /** The STT finals, in sequence. Default: 1 final for each turn. */
  readonly sttTexts?: readonly string[];
  /** The results of the STT open calls. An error fails the call. */
  readonly sttOpenErrors?: readonly (AdapterError | null)[];
}

async function createHarness(options: HarnessOptions) {
  const clock = new VirtualClock();
  const scheduler = new VirtualTimerScheduler(clock);
  const sentJson: ServerJsonEvent[] = [];
  const logs: LogLine[] = [];
  const transport: SessionTransport = {
    sendJson: (ev) => sentJson.push(ev),
    sendBinary: () => {},
    close: () => {},
    ping: () => {},
    getBufferedAmount: () => 0,
  };
  const config = {
    ...DEFAULT_SESSION_CONFIG,
    llmModels: [DEFAULT_SESSION_CONFIG.llmModels[0]!],
  };
  const sttTexts = options.sttTexts ?? ["I want to order a pizza", "Thanks"];
  const sttAdapter = new FakeSttAdapter({
    scheduler,
    turns: sttTexts.map((text) => ({ text, latencyMs: 5 })),
    ...(options.sttOpenErrors ? { openErrors: options.sttOpenErrors } : {}),
  });
  const llm = new FakeLlmAdapter({
    scheduler,
    responses: sttTexts.map((_, i) => ({
      kind: "reply" as const,
      text: `Reply number ${i + 1}.`,
      latencyMs: 5,
    })),
  });
  const turnStore = new InMemoryTurnStore();
  const turnTimer = new TurnTimer();
  const vad = scriptedVad(options.script);
  const detector = options.detector?.(scheduler);
  const vadAdapter: VadSegmenterAdapter = detector
    ? THROWING_VAD_ADAPTER
    : {
        name: "policy-vad-no-detector",
        open: async () =>
          new PolicyVadSegmenter({
            vadSession: await vad.adapter.open(),
            policy: DEFAULT_TURN_POLICY_CONFIG,
            scoreSource: NO_TURN_SCORE,
          }),
      };
  const rt = new SessionRuntime({
    sessionId: "sess-turn-detection",
    config,
    clock,
    scheduler,
    logger: createTestLogger(logs),
    vadAdapter,
    sttAdapter,
    llmAdapters: [llm],
    ttsAdapter: new FakeTtsAdapter({
      scheduler,
      turns: [
        { durationMs: 200, firstAudioLatencyMs: 20 },
        { durationMs: 200, firstAudioLatencyMs: 20 },
      ],
    }),
    toolExecutor: new FakeToolExecutor({ scheduler }),
    clipSource: new ToneClipSource(config.clips),
    turnStore,
    turnTimer,
    transport,
    ...(detector
      ? {
          turnDetection: {
            vadAdapter: vad.adapter,
            detector,
            policy: options.policy ?? POLICY_P,
            scoreTimeoutMs: options.scoreTimeoutMs ?? 300,
          },
        }
      : {}),
  });

  rt.startSession("UTC", 1);
  await advanceVirtual(scheduler, 20);

  /** Sends n mic frames, 1 frame for each 20 ms of virtual time. */
  const sendFrames = async (n: number): Promise<void> => {
    for (let i = 0; i < n; i += 1) {
      await advanceVirtual(scheduler, 20);
      rt.handleMicFrame(new Uint8Array(640));
      await flushMicrotasks();
    }
  };

  return {
    rt,
    clock,
    scheduler,
    sentJson,
    logs,
    sttAdapter,
    turnStore,
    turnTimer,
    vad,
    detector,
    sendFrames,
  };
}

type Harness = Awaited<ReturnType<typeof createHarness>>;

function fakeDetector(
  scores: readonly ScriptedTurnScore[],
  extra: { readonly audio?: boolean } = {},
): (scheduler: VirtualTimerScheduler) => FakeTurnDetectorAdapter {
  return (scheduler) =>
    new FakeTurnDetectorAdapter({ scheduler, scores, ...extra });
}

function fakeOf(h: Harness): FakeTurnDetectorAdapter {
  if (!(h.detector instanceof FakeTurnDetectorAdapter)) {
    throw new Error("The harness has no FakeTurnDetectorAdapter");
  }
  return h.detector;
}

function vadEndMs(h: Harness, turnId: number): number | null | undefined {
  return h.turnTimer.getMarks(turnId)?.vadEndMs;
}

function expectInRange(
  value: number | null | undefined,
  min: number,
  maxExclusive: number,
): void {
  expect(value).not.toBeNull();
  expect(value).not.toBeUndefined();
  expect(value).toBeGreaterThanOrEqual(min);
  expect(value).toBeLessThan(maxExclusive);
}

function turnMetrics(
  h: Harness,
  turnId: number,
): Extract<ServerJsonEvent, { type: "turn_metrics" }> | undefined {
  return h.sentJson.find(
    (e): e is Extract<ServerJsonEvent, { type: "turn_metrics" }> =>
      e.type === "turn_metrics" && e.turn_id === turnId,
  );
}

function detectorErrors(h: Harness) {
  return h.turnStore.errors.filter((e) => e.code === "turn_detector_error");
}

function clientErrorEvents(h: Harness): ServerJsonEvent[] {
  return h.sentJson.filter((e) => e.type === "error");
}

/** Runs one user turn of the script, then the reply, then the playback done of the client. */
async function runTurnWithReply(h: Harness, turnId: number): Promise<void> {
  await h.sendFrames(TURN_FRAMES);
  await advanceVirtual(h.scheduler, 1500);
  h.rt.handlePlaybackDone(turnId, 200);
  await flushMicrotasks();
}

describe("the end-of-turn policy in the runtime", () => {
  it("a complete score ends the turn before 550 ms", async () => {
    const h = await createHarness({
      script: SCRIPT_S,
      detector: fakeDetector(repeat(0.9, 40)),
    });
    await h.sendFrames(TURN_FRAMES);

    expectInRange(vadEndMs(h, 1), 256, 300);
    const session = fakeOf(h).sessions[0]!;
    expect(session.scoreInputs.map((input) => input.silenceMs)).toEqual([
      32, 64, 96, 128, 160, 192, 224,
    ]);
    expect(h.vad.openCount()).toBe(1);

    h.rt.close();
  });

  it("an incomplete score waits to incompleteSilenceMs", async () => {
    const h = await createHarness({
      script: SCRIPT_S,
      detector: fakeDetector(repeat(0, 40)),
    });
    await h.sendFrames(TURN_FRAMES);

    expectInRange(vadEndMs(h, 1), 1024, 1070);

    h.rt.close();
  });

  it("no score gives the fixed wait of 550 ms", async () => {
    const h = await createHarness({
      script: SCRIPT_S,
      detector: fakeDetector(repeat(null, 40)),
    });
    await h.sendFrames(TURN_FRAMES);

    expectInRange(vadEndMs(h, 1), 576, 620);
    expect(fakeOf(h).sessions[0]!.scoreInputs.length).toBeGreaterThan(0);

    h.rt.close();
  });

  it("the turn continues when the user speaks again in the wait", async () => {
    const h = await createHarness({
      script: SCRIPT_R,
      detector: fakeDetector(repeat(0, 80)),
    });
    await h.sendFrames(TURN_FRAMES + 40);
    await advanceVirtual(h.scheduler, 1500);

    const detectorSession = fakeOf(h).sessions[0]!;
    expect(detectorSession.startedTurnIds).toEqual([1]);
    const sttSession = h.sttAdapter.sessions[0]!;
    expect(sttSession.startedTurnIds).toEqual([1]);
    expect(sttSession.finalizedTurnIds).toEqual([1]);
    const userTurns = h.turnStore.turns.filter((t) => t.role === "user");
    expect(userTurns).toHaveLength(1);
    expect(userTurns[0]!.turnId).toBe(1);
    expectInRange(vadEndMs(h, 1), 1024, 1070);

    h.rt.close();
  });

  it("each score call gets the newest partial transcript and the silence time", async () => {
    const h = await createHarness({
      script: SCRIPT_S,
      detector: fakeDetector(repeat(null, 40)),
    });
    const sttSession = h.sttAdapter.sessions[0]!;

    // 30 frames: the speech is confirmed and the silence has not started.
    await h.sendFrames(30);
    expect(fakeOf(h).sessions[0]!.startedTurnIds).toEqual([1]);
    sttSession.injectEvent({ type: "partial", turnId: 1, text: "I want to order" });
    await flushMicrotasks();
    expect(fakeOf(h).sessions[0]!.scoreInputs).toHaveLength(0);

    // Into the silence: some score calls with the first partial.
    await h.sendFrames(20);
    const beforeSecond = fakeOf(h).sessions[0]!.scoreInputs.length;
    sttSession.injectEvent({
      type: "partial",
      turnId: 1,
      text: "I want to order a pizza",
    });
    await flushMicrotasks();
    await h.sendFrames(TURN_FRAMES - 50);

    const inputs = fakeOf(h).sessions[0]!.scoreInputs;
    expect(beforeSecond).toBeGreaterThanOrEqual(1);
    expect(inputs.length).toBeGreaterThan(beforeSecond);
    expect(inputs[0]!.silenceMs).toBe(32);
    for (const input of inputs) {
      expect(input.turnId).toBe(1);
      expect(input.silenceMs % 32).toBe(0);
    }
    for (const input of inputs.slice(0, beforeSecond)) {
      expect(input.transcript).toBe("I want to order");
    }
    for (const input of inputs.slice(beforeSecond)) {
      expect(input.transcript).toBe("I want to order a pizza");
    }
    expectInRange(vadEndMs(h, 1), 576, 620);

    h.rt.close();
  });

  it("a slow detector does not delay the frame path", async () => {
    const slowScores: ScriptedTurnScore[] = [
      { score: 0.9, delayMs: 5000 },
      { score: 0.9, delayMs: 5000 },
    ];

    const short = await createHarness({
      script: SCRIPT_S,
      detector: fakeDetector(slowScores),
      scoreTimeoutMs: 300,
    });
    await short.sendFrames(TURN_FRAMES);
    expectInRange(vadEndMs(short, 1), 576, 620);
    expect(fakeOf(short).sessions[0]!.scoreInputs.length).toBe(2);
    expect(detectorErrors(short)).toHaveLength(0);
    short.rt.close();

    const long = await createHarness({
      script: SCRIPT_S,
      detector: fakeDetector(slowScores),
      scoreTimeoutMs: 5000,
    });
    await long.sendFrames(TURN_FRAMES);
    expectInRange(vadEndMs(long, 1), 576, 620);
    expect(fakeOf(long).sessions[0]!.scoreInputs.length).toBe(1);
    expect(detectorErrors(long)).toHaveLength(0);
    long.rt.close();
  });

  it("the runtime opens, starts, pushes and closes the detector session", async () => {
    const withAudio = await createHarness({
      script: SCRIPT_S,
      detector: fakeDetector(repeat(null, 40), { audio: true }),
    });
    expect(withAudio.sentJson.some((e) => e.type === "session_ready")).toBe(true);
    expect(fakeOf(withAudio).sessions.length).toBe(1);
    await withAudio.sendFrames(TURN_FRAMES);

    const audioSession = fakeOf(withAudio).sessions[0]!;
    expect(audioSession.startedTurnIds).toEqual([1]);
    expect(audioSession.pushedFrames.length).toBeGreaterThan(0);
    expect(audioSession.pushedFrames.length).toBe(
      withAudio.sttAdapter.sessions[0]!.pushedFrames,
    );
    for (const frame of audioSession.pushedFrames) {
      expect(frame.byteLength).toBe(640);
    }
    expect(audioSession.closeCount).toBe(0);
    withAudio.rt.close();
    await flushMicrotasks();
    expect(audioSession.closeCount).toBe(1);
    expect(fakeOf(withAudio).sessions.length).toBe(1);

    const noAudio = await createHarness({
      script: SCRIPT_S,
      detector: fakeDetector(repeat(null, 40), { audio: false }),
    });
    await noAudio.sendFrames(TURN_FRAMES);
    const textSession = fakeOf(noAudio).sessions[0]!;
    expect(textSession.startedTurnIds).toEqual([1]);
    expect(textSession.pushedFrames.length).toBe(0);
    noAudio.rt.close();
    await flushMicrotasks();
    expect(textSession.closeCount).toBe(1);
  });

  it("a failed open gives one error and the fixed wait", async () => {
    const h = await createHarness({
      script: SCRIPT_S,
      detector: (scheduler) =>
        new FakeTurnDetectorAdapter({
          scheduler,
          scores: repeat(0.9, 40),
          openErrors: [turnDetectorError("detector open failed")],
        }),
    });
    expect(h.sentJson.some((e) => e.type === "session_ready")).toBe(true);
    expect(fakeOf(h).sessions).toHaveLength(0);
    await h.sendFrames(TURN_FRAMES);

    expect(h.turnStore.errors).toHaveLength(1);
    expect(h.turnStore.errors[0]).toMatchObject({
      turnId: null,
      stage: "vad",
      code: "turn_detector_error",
      recoverable: true,
      message: "detector open failed",
    });
    expect(clientErrorEvents(h)).toHaveLength(0);
    expect(
      h.logs.filter((l) => l.level === "warn" && l.msg === "turn_detector_error"),
    ).toHaveLength(1);
    expectInRange(vadEndMs(h, 1), 576, 620);

    h.rt.close();
  });

  it("a rejected score gives one error and the fixed wait", async () => {
    const h = await createHarness({
      script: SCRIPT_S,
      detector: fakeDetector([{ error: "boom" }, ...repeat(0.9, 40)]),
    });
    await runTurnWithReply(h, 1);

    const errors = detectorErrors(h);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      turnId: 1,
      stage: "vad",
      code: "turn_detector_error",
      recoverable: true,
      message: "boom",
    });
    expect(h.turnStore.errors).toHaveLength(1);
    expect(clientErrorEvents(h)).toHaveLength(0);
    expectInRange(vadEndMs(h, 1), 576, 620);
    expect(turnMetrics(h, 1)?.outcome).toBe("ok");
    const session = fakeOf(h).sessions[0]!;
    expect(session.scoreInputs).toHaveLength(1);

    // A second user turn of the same call: no new error and no score call.
    h.vad.queue.push(...SCRIPT_S);
    await runTurnWithReply(h, 2);
    expect(h.turnStore.turns.filter((t) => t.role === "user")).toHaveLength(2);
    expect(h.turnStore.errors).toHaveLength(1);
    expect(session.scoreInputs).toHaveLength(1);
    expectInRange(vadEndMs(h, 2), 576, 620);
    expect(clientErrorEvents(h)).toHaveLength(0);

    h.rt.close();
  });

  it("a score that throws gives one error and the fixed wait", async () => {
    let scoreCalls = 0;
    let closeCalls = 0;
    const throwingDetector: TurnDetectorAdapter = {
      name: "throwing-detector",
      capabilities: { audio: false },
      open: async (): Promise<TurnDetectorSession> => ({
        startTurn: (): void => {},
        score: (): Promise<number | null> => {
          scoreCalls += 1;
          throw new Error("score threw");
        },
        close: async (): Promise<void> => {
          closeCalls += 1;
        },
      }),
    };
    const h = await createHarness({
      script: SCRIPT_S,
      detector: () => throwingDetector,
    });
    await runTurnWithReply(h, 1);

    const errors = detectorErrors(h);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      turnId: 1,
      stage: "vad",
      code: "turn_detector_error",
      recoverable: true,
      message: "score threw",
    });
    expect(h.turnStore.errors).toHaveLength(1);
    expect(clientErrorEvents(h)).toHaveLength(0);
    expectInRange(vadEndMs(h, 1), 576, 620);
    expect(turnMetrics(h, 1)?.outcome).toBe("ok");
    expect(scoreCalls).toBe(1);

    h.rt.close();
    await flushMicrotasks();
    expect(closeCalls).toBe(1);
  });

  it("the detector mark is in the turn timer and turn_metrics has no new key", async () => {
    const h = await createHarness({
      script: SCRIPT_S,
      detector: fakeDetector(repeat(0.9, 40)),
    });
    await runTurnWithReply(h, 1);

    const marks = h.turnTimer.getMarks(1);
    expect(marks?.turnDetectorCalls).toBe(7);
    expect(marks?.turnDetectorScore).toBe(0.9);
    expect(marks?.tTurnDetector).not.toBeNull();
    expectInRange(marks?.vadEndMs, 256, 300);

    const withDetector = turnMetrics(h, 1);
    expect(withDetector).toBeDefined();
    const keys = Object.keys(withDetector!).sort();
    expect(keys.filter((key) => key.toLowerCase().includes("detector"))).toEqual(
      [],
    );
    h.rt.close();

    // The same call with no turnDetection option.
    const base = await createHarness({ script: SCRIPT_S });
    await runTurnWithReply(base, 1);
    const withoutDetector = turnMetrics(base, 1);
    expect(withoutDetector).toBeDefined();
    expect(keys).toEqual(Object.keys(withoutDetector!).sort());
    expectInRange(vadEndMs(base, 1), 576, 620);
    base.rt.close();
  });

  it("the detector session closes 1 time after an early close, a failed prewarm or an invalid policy", async () => {
    // 1. The call ends before the detector open resolves.
    let resolveOpen: ((session: TurnDetectorSession) => void) | null = null;
    let lateCloses = 0;
    const lateDetector: TurnDetectorAdapter = {
      name: "late-detector",
      capabilities: { audio: false },
      open: () =>
        new Promise<TurnDetectorSession>((resolve) => {
          resolveOpen = resolve;
        }),
    };
    const early = await createHarness({
      script: SCRIPT_S,
      detector: () => lateDetector,
    });
    expect(early.sentJson.some((e) => e.type === "session_ready")).toBe(false);
    early.rt.close();
    expect(resolveOpen).not.toBeNull();
    resolveOpen!({
      startTurn: (): void => {},
      score: (): Promise<number | null> => Promise.resolve(null),
      close: async (): Promise<void> => {
        lateCloses += 1;
      },
    });
    await flushMicrotasks();
    expect(lateCloses).toBe(1);
    expect(early.turnStore.errors).toHaveLength(0);

    // 2. The STT open fails 2 times: the prewarm fails.
    const sttFailure = new AdapterError({
      stage: "stt",
      code: "stt_connect_failed",
      message: "stt open failed",
      retryable: false,
    });
    const failed = await createHarness({
      script: SCRIPT_S,
      detector: fakeDetector([]),
      sttOpenErrors: [sttFailure, sttFailure],
    });
    await advanceVirtual(failed.scheduler, 100);
    expect(failed.rt.isClosed).toBe(true);
    expect(fakeOf(failed).sessions).toHaveLength(1);
    expect(fakeOf(failed).sessions[0]!.closeCount).toBe(1);
    expect(detectorErrors(failed)).toHaveLength(0);

    // 3. An invalid policy: the policy segmenter is not made, and each VAD session closes.
    const invalid = await createHarness({
      script: SCRIPT_S,
      detector: fakeDetector([]),
      policy: { ...POLICY_P, completeThreshold: 0.2 },
    });
    await advanceVirtual(invalid.scheduler, 100);
    expect(invalid.rt.isClosed).toBe(true);
    expect(invalid.sentJson.some((e) => e.type === "session_ready")).toBe(false);
    expect(invalid.vad.openCount()).toBe(2);
    expect(invalid.vad.closeCount()).toBe(2);
    expect(fakeOf(invalid).sessions[0]!.closeCount).toBe(1);
  });
});

/** Lets the microtasks and the I/O callbacks run. It uses no timer. */
async function flushIo(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("the open limit of the Smart Turn detector in the runtime", () => {
  let dir: string | null = null;
  let host: SmartTurnWorkerHost | null = null;

  afterEach(async () => {
    vi.useRealTimers();
    await host?.close();
    host = null;
    if (dir !== null) {
      await rm(dir, { recursive: true, force: true });
      dir = null;
    }
  });

  it("a worker that never loads holds session_ready for 5000 ms, then the call has no detector", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-turn-detection-"));
    const model = new TextEncoder().encode("a fake Smart Turn model file for the runtime test");
    const modelPath = path.join(dir, "fake-model.onnx");
    await writeFile(modelPath, model);
    let endLoad!: () => void;
    const workers = createFakeSmartTurnWorkers({
      load: () =>
        new Promise<void>((resolve) => {
          endLoad = resolve;
        }),
    });
    const smartTurnHost = new SmartTurnWorkerHost({
      modelPath,
      expected: {
        bytes: model.byteLength,
        sha256: createHash("sha256").update(model).digest("hex"),
      },
      env: {},
      closeTimeoutMs: 50,
      createWorker: workers.createWorker,
    });
    host = smartTurnHost;
    const scoreMessages = () =>
      workers.handles.flatMap((handle) => handle.posted).filter((m) => m.type === "score");

    // The runtime uses the virtual scheduler, so only the limit of open() is a fake timer.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const h = await createHarness({
      script: SCRIPT_S,
      detector: () => new SmartTurnTurnDetectorAdapter({ host: smartTurnHost }),
    });
    const isReady = () => h.sentJson.some((e) => e.type === "session_ready");
    // The host examines the model file with real I/O before it starts the worker.
    for (let i = 0; i < 20_000 && workers.handles.length === 0; i += 1) {
      await flushIo(1);
    }
    expect(workers.handles).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(4999);
    await flushIo();
    expect(isReady()).toBe(false);
    expect(h.turnStore.errors).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    await flushIo();
    expect(isReady()).toBe(true);
    expect(scoreMessages()).toHaveLength(0);

    // The load ends before the user turn: the worker can score, but this call has no detector.
    endLoad();
    await smartTurnHost.ready();
    await runTurnWithReply(h, 1);

    expect(scoreMessages()).toHaveLength(0);
    expect(h.turnTimer.getMarks(1)?.turnDetectorCalls ?? 0).toBe(0);
    expectInRange(vadEndMs(h, 1), 576, 620);
    expect(turnMetrics(h, 1)?.outcome).toBe("ok");
    expect(h.turnStore.errors).toHaveLength(1);
    expect(h.turnStore.errors[0]).toMatchObject({
      turnId: null,
      stage: "vad",
      code: "turn_detector_error",
      recoverable: true,
      message: "The Smart Turn detector did not open in 5000 ms.",
    });
    expect(clientErrorEvents(h)).toHaveLength(0);
    expect(
      h.logs.filter((l) => l.level === "warn" && l.msg === "turn_detector_error"),
    ).toHaveLength(1);
    expect(smartTurnHost.stats.workerStarts).toBe(1);

    h.rt.close();
  });
});
