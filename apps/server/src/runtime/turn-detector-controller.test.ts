import { describe, expect, it, vi, type Mock } from "vitest";
import {
  FakeTurnDetectorAdapter,
  type FakeTurnDetectorSession,
  type ScriptedTurnScore,
} from "../adapters/fakes/fake-turn-detector.js";
import type { TurnDetectorInput, TurnDetectorSession } from "../adapters/types.js";
import { TurnTimer } from "../metrics/turn-timer.js";
import { VirtualClock } from "./clock.js";
import { VirtualTimerScheduler } from "./timers.js";
import {
  TurnDetectorController,
  type TurnDetectorErrorReport,
} from "./turn-detector-controller.js";

// Locked test of the verifier (run 20261226-1012-turnrt, subtask S3).
// The score-call controller: a maximum of 1 open call, the time limit, aborts, the transcript and one error report.

interface Harness {
  readonly clock: VirtualClock;
  readonly scheduler: VirtualTimerScheduler;
  readonly turnTimer: TurnTimer;
  readonly onError: Mock<(report: TurnDetectorErrorReport) => void>;
  readonly controller: TurnDetectorController;
}

interface FakeHarness extends Harness {
  readonly session: FakeTurnDetectorSession;
}

/** Lets the promise callbacks of the controller run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function advance(h: Harness, ms: number): Promise<void> {
  h.scheduler.advanceBy(ms);
  await settle();
}

function harnessFor(
  session: TurnDetectorSession,
  options: { readonly audio?: boolean; readonly scoreTimeoutMs?: number; readonly clock?: VirtualClock; readonly scheduler?: VirtualTimerScheduler } = {},
): Harness {
  const clock = options.clock ?? new VirtualClock();
  const scheduler = options.scheduler ?? new VirtualTimerScheduler(clock);
  const turnTimer = new TurnTimer();
  const onError = vi.fn<(report: TurnDetectorErrorReport) => void>();
  const controller = new TurnDetectorController({
    session,
    audio: options.audio ?? false,
    scoreTimeoutMs: options.scoreTimeoutMs ?? 300,
    clock,
    scheduler,
    turnTimer,
    onError,
  });
  return { clock, scheduler, turnTimer, onError, controller };
}

async function fakeHarness(
  scores: readonly ScriptedTurnScore[],
  options: { readonly audio?: boolean; readonly scoreTimeoutMs?: number } = {},
): Promise<FakeHarness> {
  const clock = new VirtualClock();
  const scheduler = new VirtualTimerScheduler(clock);
  const adapter = new FakeTurnDetectorAdapter({ scheduler, scores, audio: options.audio ?? false });
  const session = await adapter.open();
  return { ...harnessFor(session, { ...options, clock, scheduler }), session };
}

/** A session that is not the fake: each method can be replaced. */
function inlineSession(overrides: Partial<TurnDetectorSession> = {}): TurnDetectorSession & { closeCount: number } {
  const session = {
    closeCount: 0,
    startTurn: (): void => {},
    push: (): void => {},
    score: (): Promise<number | null> => Promise.resolve(null),
    close: async (): Promise<void> => {
      session.closeCount += 1;
    },
    ...overrides,
  };
  return session;
}

function frame(fill: number): Uint8Array {
  return new Uint8Array(640).fill(fill);
}

describe("TurnDetectorController", () => {
  it("makes one score call and records its mark in the turn timer", async () => {
    const h = await fakeHarness([0.9]);
    h.controller.startTurn(1, []);
    h.controller.onSilentWindow(32);
    expect(h.session.startedTurnIds).toEqual([1]);
    expect(h.session.scoreInputs).toEqual([{ turnId: 1, transcript: "", silenceMs: 32 }]);

    await settle();
    expect(h.controller.currentScore()).toBe(0.9);
    expect(h.controller.openScoreCalls).toBe(0);
    expect(h.turnTimer.getMarks(1)).toMatchObject({
      turnDetectorScore: 0.9,
      turnDetectorCalls: 1,
      turnDetectorMs: 0,
    });
    expect(h.onError).not.toHaveBeenCalled();
  });

  it("has a maximum of 1 open score call", async () => {
    const h = await fakeHarness([{ score: 0.9, delayMs: 100 }]);
    h.controller.startTurn(1, []);
    h.controller.onSilentWindow(32);
    h.controller.onSilentWindow(64);
    h.controller.onSilentWindow(96);
    expect(h.session.scoreInputs).toHaveLength(1);
    expect(h.controller.openScoreCalls).toBe(1);
    expect(h.controller.currentScore()).toBeNull();

    await advance(h, 100);
    expect(h.controller.currentScore()).toBe(0.9);
    expect(h.controller.openScoreCalls).toBe(0);
    expect(h.turnTimer.getMarks(1)).toMatchObject({ turnDetectorMs: 100, turnDetectorCalls: 1 });
  });

  it("aborts a slow call at the time limit, with no error, and permits a new call", async () => {
    const h = await fakeHarness([{ score: 0.9, delayMs: 5000 }], { scoreTimeoutMs: 300 });
    h.controller.startTurn(1, []);
    h.controller.onSilentWindow(32);
    expect(h.session.scoreInputs).toHaveLength(1);

    await advance(h, 299);
    expect(h.controller.openScoreCalls).toBe(1);

    await advance(h, 1);
    expect(h.controller.openScoreCalls).toBe(0);
    expect(h.controller.currentScore()).toBeNull();
    expect(h.controller.failed).toBe(false);
    expect(h.onError).toHaveBeenCalledTimes(0);

    await advance(h, 5000);
    expect(h.controller.currentScore()).toBeNull();
    expect(h.turnTimer.getMarks(1)?.turnDetectorCalls ?? 0).toBe(0);

    h.controller.onSilentWindow(352);
    expect(h.session.scoreInputs).toHaveLength(2);
    expect(h.session.scoreInputs[1]).toEqual({ turnId: 1, transcript: "", silenceMs: 352 });
  });

  it("gives the AbortSignal of the call to the session and aborts it at the time limit", async () => {
    const signals: AbortSignal[] = [];
    const h = harnessFor(
      inlineSession({
        score: (_input: TurnDetectorInput, signal: AbortSignal) => {
          signals.push(signal);
          return new Promise<number | null>(() => {});
        },
      }),
      { scoreTimeoutMs: 300 },
    );
    h.controller.startTurn(1, []);
    h.controller.onSilentWindow(32);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);
    await advance(h, 300);
    expect(signals[0]!.aborted).toBe(true);
    expect(h.onError).not.toHaveBeenCalled();
  });

  it("speech aborts the open call: its late result is not used and is not an error", async () => {
    const h = await fakeHarness([{ score: 0.9, delayMs: 100 }]);
    h.controller.startTurn(1, []);
    h.controller.onSilentWindow(32);
    h.controller.onVoicedWindow();
    expect(h.controller.openScoreCalls).toBe(0);
    await advance(h, 200);
    expect(h.controller.currentScore()).toBeNull();
    expect(h.onError).toHaveBeenCalledTimes(0);
    expect(h.controller.failed).toBe(false);
  });

  it("a stored score becomes null after a voiced window, the speech end, abortTurn and close", async () => {
    const actions: Array<[string, (c: TurnDetectorController) => unknown]> = [
      ["onVoicedWindow", (c) => c.onVoicedWindow()],
      ["onSpeechEnd", (c) => c.onSpeechEnd()],
      ["abortTurn(1)", (c) => c.abortTurn(1)],
      ["close", (c) => c.close()],
      ["startTurn(2)", (c) => c.startTurn(2, [])],
    ];
    for (const [label, action] of actions) {
      const h = await fakeHarness([0.9]);
      h.controller.startTurn(1, []);
      h.controller.onSilentWindow(32);
      await settle();
      expect(h.controller.currentScore(), label).toBe(0.9);
      await action(h.controller);
      expect(h.controller.currentScore(), label).toBeNull();
    }

    const h = await fakeHarness([0.9]);
    h.controller.startTurn(1, []);
    h.controller.onSilentWindow(32);
    await settle();
    h.controller.abortTurn(2);
    expect(h.controller.currentScore()).toBe(0.9);
  });

  it("the turn stays active after a voiced window: the next silent window makes a new call", async () => {
    const h = await fakeHarness([0.9, 0.2]);
    h.controller.startTurn(1, []);
    h.controller.onSilentWindow(32);
    await settle();
    h.controller.onVoicedWindow();
    h.controller.onSilentWindow(32);
    await settle();
    expect(h.session.scoreInputs).toHaveLength(2);
    expect(h.controller.currentScore()).toBe(0.2);
  });

  it("keeps the newest transcript of the turn: the finals, then the newest partial", async () => {
    const h = await fakeHarness([]);
    h.controller.startTurn(1, []);
    h.controller.onSttEvent({ type: "partial", turnId: 1, text: "I want to" });
    expect(h.controller.transcript).toBe("I want to");

    h.controller.onSttEvent({ type: "final", turnId: 1, text: "I want to order", fromFinalize: false });
    h.controller.onSttEvent({ type: "partial", turnId: 1, text: "a pizza" });
    expect(h.controller.transcript).toBe("I want to order a pizza");

    h.controller.onSttEvent({ type: "partial", turnId: 2, text: "other turn" });
    h.controller.onSttEvent({ type: "final", turnId: 2, text: "other turn", fromFinalize: true });
    expect(h.controller.transcript).toBe("I want to order a pizza");

    h.controller.onSilentWindow(32);
    expect(h.session.scoreInputs).toEqual([
      { turnId: 1, transcript: "I want to order a pizza", silenceMs: 32 },
    ]);

    await settle();
    h.controller.onSpeechEnd();
    h.controller.startTurn(2, []);
    expect(h.controller.transcript).toBe("");
  });

  it("a rejected score gives 1 error report, and the controller then makes no call", async () => {
    const h = await fakeHarness([{ error: "boom" }]);
    h.controller.startTurn(1, []);
    h.controller.onSilentWindow(32);
    await settle();
    expect(h.onError).toHaveBeenCalledTimes(1);
    const report = h.onError.mock.calls[0]![0];
    expect(report.turnId).toBe(1);
    expect(report.message).toContain("boom");
    expect(h.controller.failed).toBe(true);
    expect(h.controller.currentScore()).toBeNull();

    h.controller.onSilentWindow(64);
    expect(h.session.scoreInputs).toHaveLength(1);
    h.controller.startTurn(2, []);
    expect(h.session.startedTurnIds).toEqual([1]);
    h.controller.onSilentWindow(32);
    expect(h.session.scoreInputs).toHaveLength(1);
    expect(h.controller.currentScore()).toBeNull();
    expect(h.onError).toHaveBeenCalledTimes(1);
  });

  it("a score that is not valid gives 1 error report", async () => {
    const h = await fakeHarness([1.5]);
    h.controller.startTurn(1, []);
    h.controller.onSilentWindow(32);
    await settle();
    expect(h.onError).toHaveBeenCalledTimes(1);
    expect(h.onError.mock.calls[0]![0].turnId).toBe(1);
    expect(h.controller.failed).toBe(true);
    expect(h.controller.currentScore()).toBeNull();
  });

  it("a score that throws gives 1 error report", async () => {
    const h = harnessFor(
      inlineSession({
        score: () => {
          throw new Error("sync boom");
        },
      }),
    );
    h.controller.startTurn(1, []);
    expect(() => h.controller.onSilentWindow(32)).not.toThrow();
    await settle();
    expect(h.onError).toHaveBeenCalledTimes(1);
    expect(h.onError.mock.calls[0]![0].message).toContain("sync boom");
    expect(h.controller.failed).toBe(true);
    expect(h.controller.openScoreCalls).toBe(0);
    expect(h.controller.currentScore()).toBeNull();
  });

  it("a startTurn that throws gives 1 error report", async () => {
    const h = harnessFor(
      inlineSession({
        startTurn: () => {
          throw new Error("start boom");
        },
      }),
    );
    expect(() => h.controller.startTurn(1, [])).not.toThrow();
    await settle();
    expect(h.onError).toHaveBeenCalledTimes(1);
    expect(h.onError.mock.calls[0]![0].message).toContain("start boom");
    expect(h.controller.failed).toBe(true);
  });

  it("two failures give 1 error report; close() still closes the session 1 time and resolves", async () => {
    const session = inlineSession({
      score: () => Promise.reject(new Error("first")),
    });
    session.close = async () => {
      session.closeCount += 1;
      throw new Error("second");
    };
    const h = harnessFor(session);
    h.controller.startTurn(1, []);
    h.controller.onSilentWindow(32);
    await settle();
    expect(h.onError).toHaveBeenCalledTimes(1);
    await expect(h.controller.close()).resolves.toBeUndefined();
    await h.controller.close();
    expect(session.closeCount).toBe(1);
    expect(h.onError).toHaveBeenCalledTimes(1);
  });

  it("a rejected close() is a failure, and close() resolves", async () => {
    const session = inlineSession();
    session.close = async () => {
      session.closeCount += 1;
      throw new Error("close boom");
    };
    const h = harnessFor(session);
    await expect(h.controller.close()).resolves.toBeUndefined();
    expect(session.closeCount).toBe(1);
    expect(h.onError).toHaveBeenCalledTimes(1);
    expect(h.controller.failed).toBe(true);
  });

  it("with audio true, it pushes the pre-roll frames and the frames of the active turn", async () => {
    const h = await fakeHarness([], { audio: true });
    const f1 = frame(1);
    const f2 = frame(2);
    const f3 = frame(3);
    h.controller.startTurn(1, [f1, f2]);
    h.controller.pushFrame(f3);
    expect(h.session.pushedFrames).toHaveLength(3);
    expect(h.session.pushedFrames.map((f) => f[0])).toEqual([1, 2, 3]);

    h.controller.onSpeechEnd();
    h.controller.pushFrame(frame(4));
    expect(h.session.pushedFrames).toHaveLength(3);
  });

  it("with audio false, it pushes no frame", async () => {
    const h = await fakeHarness([], { audio: false });
    h.controller.startTurn(1, [frame(1), frame(2)]);
    h.controller.pushFrame(frame(3));
    expect(h.session.pushedFrames).toHaveLength(0);
    expect(h.session.startedTurnIds).toEqual([1]);
  });

  it("close() closes the session 1 time; with no active turn, the window calls do nothing", async () => {
    const h = await fakeHarness([0.9]);
    h.controller.onSilentWindow(32);
    expect(h.session.scoreInputs).toHaveLength(0);
    expect(() => h.controller.onVoicedWindow()).not.toThrow();
    expect(h.controller.currentScore()).toBeNull();

    await h.controller.close();
    await h.controller.close();
    expect(h.session.closeCount).toBe(1);
    expect(h.onError).not.toHaveBeenCalled();
  });

  it("close() aborts the open call", async () => {
    const h = await fakeHarness([{ score: 0.9, delayMs: 100 }]);
    h.controller.startTurn(1, []);
    h.controller.onSilentWindow(32);
    expect(h.controller.openScoreCalls).toBe(1);
    await h.controller.close();
    expect(h.controller.openScoreCalls).toBe(0);
    await advance(h, 200);
    expect(h.controller.currentScore()).toBeNull();
    expect(h.onError).not.toHaveBeenCalled();
    expect(h.session.closeCount).toBe(1);
  });
});
