// Locked test of subtask S3 (run 20261228-1511-smartturn). The verifier wrote it before the code.
// The Smart Turn adapter and its session with a fake score host: no worker, no model file.
// Run 20261228-2125-stfix, item f4: a second startTurn of the same turn ID now clears the samples (1 test changed).
// Queue row 75, stfix-f1: a second startTurn of the same turn ID keeps the samples again (1 test changed). The runtime gives only new frames.
import { describe, expect, it, vi } from "vitest";
import { AdapterError, type TurnDetectorInput } from "../types.js";
import { turnDetectorError } from "./errors.js";
import type { SmartTurnScoreHost, SmartTurnScoreResult } from "./smart-turn-host.js";
import { SMART_TURN_ADAPTER_NAME, SmartTurnTurnDetectorAdapter, SmartTurnTurnDetectorSession } from "./smart-turn.js";

interface ScoreCall {
  readonly owner: object;
  readonly samples: Int16Array;
  readonly signal: AbortSignal;
}

/** A fake host. Each score call gets the next result, or waits when `hold` is true. */
function fakeHost(options: { readonly ready?: () => Promise<void>; readonly hold?: boolean } = {}): {
  readonly host: SmartTurnScoreHost;
  readonly readyCalls: () => number;
  readonly calls: ScoreCall[];
  readonly release: (result: SmartTurnScoreResult) => void;
  readonly fail: (error: unknown) => void;
} {
  let readyCalls = 0;
  const calls: ScoreCall[] = [];
  const waiting: { resolve: (r: SmartTurnScoreResult) => void; reject: (e: unknown) => void }[] = [];
  const host: SmartTurnScoreHost = {
    ready: () => {
      readyCalls += 1;
      return options.ready ? options.ready() : Promise.resolve();
    },
    score: (owner, samples, signal) => {
      calls.push({ owner, samples, signal });
      if (!options.hold) return Promise.resolve({ probability: 0.8125, preparationMs: 3, inferenceMs: 4 });
      return new Promise<SmartTurnScoreResult>((resolve, reject) => waiting.push({ resolve, reject }));
    },
  };
  return {
    host,
    readyCalls: () => readyCalls,
    calls,
    release: (result) => waiting.shift()?.resolve(result),
    fail: (error) => waiting.shift()?.reject(error),
  };
}

/** One 640 B PCM16LE frame: sample j has the value first + j. */
function frame(first: number): Uint8Array {
  const bytes = new Uint8Array(640);
  const view = new DataView(bytes.buffer);
  for (let j = 0; j < 320; j += 1) view.setInt16(2 * j, (first + j) % 32768, true);
  return bytes;
}

const input = (turnId: number): TurnDetectorInput => ({ turnId, transcript: "", silenceMs: 0 });

async function openSession(host: SmartTurnScoreHost): Promise<SmartTurnTurnDetectorSession> {
  const session = await new SmartTurnTurnDetectorAdapter({ host }).open();
  expect(session).toBeInstanceOf(SmartTurnTurnDetectorSession);
  return session as SmartTurnTurnDetectorSession;
}

async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("The promise did not reject.");
}

describe("SmartTurnTurnDetectorAdapter", () => {
  it('has the name "smart-turn" and reads the audio', () => {
    const adapter = new SmartTurnTurnDetectorAdapter({ host: fakeHost().host });
    expect(SMART_TURN_ADAPTER_NAME).toBe("smart-turn");
    expect(adapter.name).toBe("smart-turn");
    expect(adapter.capabilities).toEqual({ audio: true });
  });

  it("open() waits for host.ready() and gives a new session for each open", async () => {
    const fake = fakeHost();
    const adapter = new SmartTurnTurnDetectorAdapter({ host: fake.host });
    const first = await adapter.open();
    const second = await adapter.open();
    expect(fake.readyCalls()).toBe(2);
    expect(first).not.toBe(second);
  });

  it("open() rejects with the error of host.ready()", async () => {
    const fake = fakeHost({ ready: () => Promise.reject(turnDetectorError("no model")) });
    const error = await errorOf(new SmartTurnTurnDetectorAdapter({ host: fake.host }).open());
    expect(error).toBeInstanceOf(AdapterError);
    expect(error).toMatchObject({ stage: "vad", code: "turn_detector_error" });
  });
});

describe("SmartTurnTurnDetectorSession samples", () => {
  it("keeps the pushed samples in time order, and samples() gives a copy", async () => {
    const session = await openSession(fakeHost().host);
    session.startTurn(1);
    session.push(frame(0));
    session.push(frame(1000));
    expect(session.sampleCount).toBe(640);
    const samples = session.samples();
    expect(samples).toBeInstanceOf(Int16Array);
    expect(samples).toHaveLength(640);
    expect([samples[0], samples[319], samples[320], samples[639]]).toEqual([0, 319, 1000, 1319]);
    samples.fill(5);
    expect(session.samples()[0]).toBe(0);
    expect(session.sampleCount).toBe(640);
  });

  it("keeps only the last 128000 samples", async () => {
    const session = await openSession(fakeHost().host);
    session.startTurn(1);
    for (let i = 0; i < 401; i += 1) session.push(frame(i * 7));
    expect(session.sampleCount).toBe(128000);
    const samples = session.samples();
    expect(samples).toHaveLength(128000);
    // 401 frames are 128320 samples, so the first frame is gone.
    expect(samples[0]).toBe(7);
    expect(samples[127999]).toBe((400 * 7 + 319) % 32768);
  });

  it("startTurn clears the samples of a different turn and keeps the samples of the same turn", async () => {
    const session = await openSession(fakeHost().host);
    session.startTurn(1);
    session.push(frame(0));
    expect(session.sampleCount).toBe(320);
    session.startTurn(1);
    expect(session.sampleCount).toBe(320);
    session.push(frame(25));
    expect(session.sampleCount).toBe(640);
    expect(session.samples()[0]).toBe(0);
    expect(session.samples()[320]).toBe(25);
    session.startTurn(2);
    expect(session.sampleCount).toBe(0);
    expect(session.samples()).toHaveLength(0);
    session.push(frame(50));
    expect(session.samples()[0]).toBe(50);
  });

  it("push accepts only 640 B frames and calls no host method", async () => {
    const fake = fakeHost();
    const session = await openSession(fake.host);
    const readyBefore = fake.readyCalls();
    session.startTurn(1);
    for (const length of [320, 641, 0]) {
      let thrown: unknown = null;
      try {
        session.push(new Uint8Array(length));
      } catch (error) {
        thrown = error;
      }
      expect(thrown, `frame of ${length} bytes`).toBeInstanceOf(AdapterError);
      expect(thrown).toMatchObject({ stage: "vad", code: "turn_detector_error" });
    }
    for (let i = 0; i < 50; i += 1) session.push(frame(i));
    expect(fake.calls).toHaveLength(0);
    expect(fake.readyCalls()).toBe(readyBefore);
  });
});

describe("SmartTurnTurnDetectorSession score", () => {
  it("gives null with no sample, and does not call the host", async () => {
    const fake = fakeHost();
    const session = await openSession(fake.host);
    session.startTurn(1);
    expect(await session.score(input(1), new AbortController().signal)).toBeNull();
    expect(fake.calls).toHaveLength(0);
  });

  it("gives the probability of the host for the samples of the turn, and keeps lastResult", async () => {
    const fake = fakeHost();
    const session = await openSession(fake.host);
    expect(session.lastResult).toBeNull();
    session.startTurn(3);
    session.push(frame(10));
    const signal = new AbortController().signal;
    expect(await session.score(input(3), signal)).toBe(0.8125);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.owner).toBe(session);
    expect(fake.calls[0]!.signal).toBe(signal);
    expect([...fake.calls[0]!.samples]).toEqual([...session.samples()]);
    expect(session.lastResult).toEqual({ probability: 0.8125, preparationMs: 3, inferenceMs: 4 });
  });

  it("does not read the transcript or silenceMs of the input", async () => {
    const fake = fakeHost();
    const session = await openSession(fake.host);
    session.startTurn(1);
    session.push(frame(0));
    const guarded = {
      turnId: 1,
      get transcript(): string {
        throw new Error("score() read the transcript");
      },
      get silenceMs(): number {
        throw new Error("score() read silenceMs");
      },
    } as TurnDetectorInput;
    expect(await session.score(guarded, new AbortController().signal)).toBe(0.8125);
  });

  it("gives the host the samples of the time of the call: frames pushed later do not count", async () => {
    const fake = fakeHost({ hold: true });
    const session = await openSession(fake.host);
    session.startTurn(1);
    session.push(frame(0));
    session.push(frame(1));
    const pending = session.score(input(1), new AbortController().signal);
    session.push(frame(2));
    session.push(frame(3));
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    expect(fake.calls[0]!.samples).toHaveLength(640);
    fake.release({ probability: 0.25, preparationMs: 1, inferenceMs: 1 });
    expect(await pending).toBe(0.25);
  });

  it("rejects at once with the code aborted for an aborted signal, and does not call the host", async () => {
    const fake = fakeHost();
    const session = await openSession(fake.host);
    session.startTurn(1);
    session.push(frame(0));
    const controller = new AbortController();
    controller.abort();
    const error = await errorOf(session.score(input(1), controller.signal));
    expect(error).toBeInstanceOf(AdapterError);
    expect(error).toMatchObject({ stage: "vad", code: "aborted" });
    expect(fake.calls).toHaveLength(0);
    // The signal is examined before the closed state.
    await session.close();
    expect(await errorOf(session.score(input(1), controller.signal))).toMatchObject({ code: "aborted" });
  });

  it("rejects with turn_detector_error after close, and does not call the host", async () => {
    const fake = fakeHost();
    const session = await openSession(fake.host);
    session.startTurn(1);
    session.push(frame(0));
    await session.close();
    const error = await errorOf(session.score(input(1), new AbortController().signal));
    expect(error).toBeInstanceOf(AdapterError);
    expect(error).toMatchObject({ stage: "vad", code: "turn_detector_error" });
    expect(fake.calls).toHaveLength(0);
  });

  it("rejects with the error of the host", async () => {
    const fake = fakeHost({ hold: true });
    const session = await openSession(fake.host);
    session.startTurn(1);
    session.push(frame(0));
    const pending = errorOf(session.score(input(1), new AbortController().signal));
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    fake.fail(turnDetectorError("worker stopped"));
    expect(await pending).toMatchObject({ stage: "vad", code: "turn_detector_error" });
  });
});
