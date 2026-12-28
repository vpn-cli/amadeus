// The capacity of 1 Smart Turn worker: how many sessions get a score inside the time limit of the score call.
// The host, the adapter sessions and the controllers are real. The worker is a fake: each score takes 94 ms.
// All times are virtual (VirtualClock), so the load of the machine does not change a result.
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, type MockInstance, vi } from "vitest";
import { createFakeSmartTurnWorkers } from "../adapters/fakes/fake-smart-turn-worker.js";
import { SmartTurnWorkerHost } from "../adapters/turn-detector/smart-turn-host.js";
import type { SmartTurnRunner } from "../adapters/turn-detector/smart-turn-worker.js";
import { SmartTurnTurnDetectorAdapter } from "../adapters/turn-detector/smart-turn.js";
import type { TurnDetectorSession } from "../adapters/types.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import { VirtualClock } from "./clock.js";
import { VirtualTimerScheduler } from "./timers.js";
import { TurnDetectorController, type TurnDetectorErrorReport } from "./turn-detector-controller.js";

/**
 * The time of 1 score in the fake worker. A score call with the real model had a median of 94.3 ms
 * (n = 140 score calls, docs/smart-turn-adapter.md).
 */
const SCORE_MS = 94;
/** The default time limit of 1 score call (DEFAULT_TURN_DETECTOR_TIMEOUT_MS). */
const LIMIT_MS = 300;
/** The time of 1 VAD window. The policy segmenter calls onSilentWindow at each silent window. */
const WINDOW_MS = 32;
/** 33 VAD windows. */
const SILENCE_MS = 1056;
const TURN_ID = 1;

let dir: string;
let modelPath: string;
let expected: { readonly bytes: number; readonly sha256: string };

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "amadeus-smart-turn-capacity-"));
  const bytes = new TextEncoder().encode("a fake Smart Turn model file for the capacity test");
  modelPath = path.join(dir, "fake-model.onnx");
  await writeFile(modelPath, bytes);
  expected = { bytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Lets all pending promise callbacks run. The fake worker uses only microtasks, so 1 round is sufficient. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

interface Caller {
  readonly controller: TurnDetectorController;
  /** The score method of the adapter session. It counts the score calls of the controller. */
  readonly score: MockInstance<TurnDetectorSession["score"]>;
  /** The duration of each score call that gave a result (turnDetectorMs of the TurnTimer), in ms. */
  readonly durations: number[];
}

/** Some sessions that share 1 host, 1 worker and 1 virtual clock. */
class SharedWorker {
  readonly callers: Caller[] = [];
  readonly errors: TurnDetectorErrorReport[] = [];
  /** The highest value of host.stats.queued. */
  maxQueued = 0;
  /** The highest count of runs at the same time in the worker. */
  maxParallelRuns = 0;
  #parallelRuns = 0;
  readonly #timers: TurnTimer[] = [];
  readonly #clock = new VirtualClock();
  readonly #scheduler = new VirtualTimerScheduler(this.#clock);
  readonly #host: SmartTurnWorkerHost;

  constructor() {
    const runner: SmartTurnRunner = {
      inputNames: ["input_features"],
      outputNames: ["logits"],
      run: () => {
        this.#parallelRuns += 1;
        this.maxParallelRuns = Math.max(this.maxParallelRuns, this.#parallelRuns);
        return new Promise((resolve) => {
          this.#scheduler.schedule(SCORE_MS, () => {
            this.#parallelRuns -= 1;
            resolve(0.5);
          });
        });
      },
    };
    const { createWorker } = createFakeSmartTurnWorkers({ runner });
    this.#host = new SmartTurnWorkerHost({ modelPath, expected, env: {}, createWorker });
  }

  /** Opens 1 session with an active turn that has 1 audio frame. */
  async addSession(scoreTimeoutMs: number): Promise<void> {
    const adapter = new SmartTurnTurnDetectorAdapter({ host: this.#host });
    const session = await adapter.open();
    const score = vi.spyOn(session, "score");
    const turnTimer = new TurnTimer();
    const controller = new TurnDetectorController({
      session,
      audio: adapter.capabilities.audio,
      scoreTimeoutMs,
      clock: this.#clock,
      scheduler: this.#scheduler,
      turnTimer,
      onError: (report) => this.errors.push(report),
    });
    controller.startTurn(TURN_ID, [new Uint8Array(640).fill(1)]);
    this.#timers.push(turnTimer);
    this.callers.push({ controller, score, durations: [] });
  }

  /** The same silent VAD window for each session, at the same virtual time. */
  async silentWindow(silenceMs: number): Promise<void> {
    for (const { controller } of this.callers) controller.onSilentWindow(silenceMs);
    this.#sample();
    await settle();
    this.#sample();
  }

  /** Moves the virtual time in steps of 1 ms. The promises settle after each step. */
  async advance(ms: number): Promise<void> {
    for (let i = 0; i < ms; i += 1) {
      this.#scheduler.advanceBy(1);
      await settle();
      this.#sample();
    }
  }

  /** Silence with a window at each 32 ms. Then the time moves on until each open score call has ended. */
  async silence(ms: number): Promise<void> {
    for (let at = 0; at < ms; at += WINDOW_MS) {
      await this.silentWindow(at + WINDOW_MS);
      await this.advance(WINDOW_MS);
    }
    await this.advance(LIMIT_MS);
    expect(this.callers.map(({ controller }) => controller.openScoreCalls)).toEqual(this.callers.map(() => 0));
  }

  /** Each session is on: no error report and no failed controller. */
  expectNoError(): void {
    expect(this.errors).toEqual([]);
    expect(this.callers.map(({ controller }) => controller.failed)).toEqual(this.callers.map(() => false));
  }

  /** Stops the worker. A run that goes on in the worker needs its virtual time to end. */
  async close(): Promise<void> {
    const closing = this.#host.close();
    await this.advance(SCORE_MS);
    await closing;
  }

  #sample(): void {
    this.maxQueued = Math.max(this.maxQueued, this.#host.stats.queued);
    this.callers.forEach(({ durations }, i) => {
      const marks = this.#timers[i]!.getMarks(TURN_ID);
      if (marks !== undefined && marks.turnDetectorCalls > durations.length) {
        durations.push(marks.turnDetectorMs!);
      }
    });
  }
}

const open: SharedWorker[] = [];

afterEach(async () => {
  for (const shared of open.splice(0)) await shared.close();
});

async function sessionsOnOneWorker(count: number, scoreTimeoutMs = LIMIT_MS): Promise<SharedWorker> {
  const shared = new SharedWorker();
  open.push(shared);
  for (let i = 0; i < count; i += 1) await shared.addSession(scoreTimeoutMs);
  return shared;
}

const durationsOf = (shared: SharedWorker): number[][] => shared.callers.map(({ durations }) => durations);
const resultsOf = (shared: SharedWorker): number[] => shared.callers.map(({ durations }) => durations.length);
const callsOf = (shared: SharedWorker): number[] => shared.callers.map(({ score }) => score.mock.calls.length);

describe("the capacity of 1 Smart Turn worker with scores of 94 ms", () => {
  it("1, 2 and 3 sessions that score at the same time each get a result inside 300 ms", async () => {
    const measured: number[][] = [];
    for (const count of [1, 2, 3]) {
      const shared = await sessionsOnOneWorker(count);
      await shared.silentWindow(WINDOW_MS);
      await shared.advance(LIMIT_MS);
      expect(resultsOf(shared)).toEqual(shared.callers.map(() => 1));
      expect(shared.maxParallelRuns).toBe(1);
      shared.expectNoError();
      measured.push(durationsOf(shared).flat());
    }
    expect(measured).toEqual([[94], [94, 188], [94, 188, 282]]);
  });

  // 1 worker does 1 run at a time, because onnxruntime-node does session.run synchronously in the thread.
  // Thus 4 runs of 94 ms need 376 ms, and the result of the fourth session comes after the limit of 300 ms.
  it("4 sessions that score at the same time: 3 get a result inside 300 ms, and the fourth call aborts with no error", async () => {
    const shared = await sessionsOnOneWorker(4);
    const fourth = shared.callers[3]!;
    await shared.silentWindow(WINDOW_MS);
    await shared.advance(LIMIT_MS - 1);
    expect(fourth.controller.openScoreCalls).toBe(1);
    await shared.advance(1);
    expect(fourth.controller.openScoreCalls).toBe(0);
    await expect(fourth.score.mock.results[0]!.value).rejects.toMatchObject({ stage: "vad", code: "aborted" });

    // At 400 ms, the 4 runs have ended. The controller does not use the late result of the fourth run.
    await shared.advance(100);
    expect(durationsOf(shared)).toEqual([[94], [188], [282], []]);
    expect(shared.callers.map(({ controller }) => controller.currentScore())).toEqual([0.5, 0.5, 0.5, null]);
    expect(shared.maxParallelRuns).toBe(1);
    expect(shared.maxQueued).toBeLessThanOrEqual(4);
    shared.expectNoError();
  });

  it("with a time limit of 400 ms, 4 sessions that score at the same time each get a result, the last one after 376 ms", async () => {
    const shared = await sessionsOnOneWorker(4, 400);
    await shared.silentWindow(WINDOW_MS);
    await shared.advance(400);
    expect(durationsOf(shared)).toEqual([[94], [188], [282], [376]]);
    expect(shared.maxParallelRuns).toBe(1);
    expect(shared.maxQueued).toBeLessThanOrEqual(4);
    shared.expectNoError();
  });

  it("3 sessions in silence for 1056 ms: each score call gets a result inside 300 ms", async () => {
    const shared = await sessionsOnOneWorker(3);
    await shared.silence(SILENCE_MS);
    expect(callsOf(shared)).toEqual([5, 4, 4]);
    expect(resultsOf(shared)).toEqual(callsOf(shared));
    expect(Math.max(...durationsOf(shared).flat())).toBe(282);
    expect(shared.maxParallelRuns).toBe(1);
    shared.expectNoError();
  });

  // The first 3 sessions also lose some results: a run of an aborted call goes on in the worker until its end.
  it("4 sessions in silence for 1056 ms: the fourth session gets no result, and no call is an error", async () => {
    const shared = await sessionsOnOneWorker(4);
    await shared.silence(SILENCE_MS);
    expect(callsOf(shared)).toEqual([4, 4, 4, 4]);
    expect(resultsOf(shared)).toEqual([2, 2, 2, 0]);
    expect(Math.max(...durationsOf(shared).flat())).toBeLessThanOrEqual(LIMIT_MS);
    expect(shared.maxParallelRuns).toBe(1);
    expect(shared.maxQueued).toBeLessThanOrEqual(4);
    shared.expectNoError();
  });
});
