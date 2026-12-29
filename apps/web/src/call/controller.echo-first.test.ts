// @vitest-environment node
// The first reply of a call with an echo, in the call controller with the real client VAD. The audio is
// synthetic (see ./__test__/first-reply-scene.ts). No recording of a real call is here, and no test
// needs an API key.
import { beforeAll, describe, expect, it } from "vitest";
import { replayCall, type ReplayInput, type ReplayResult } from "./__test__/call-replay.js";
import {
  RATE,
  REPLY_AT_MS,
  firstReplyScene,
  type FirstReplyScene,
} from "./__test__/first-reply-scene.js";
import { loadReplayVadModel, type ReplayVadModel } from "./__test__/replay-vad.js";

let model: ReplayVadModel;
async function run(input: FirstReplyScene, options: Partial<ReplayInput> = {}): Promise<ReplayResult> {
  // A replay needs much CPU time. Vitest must get time between 2 replays, or its worker has a timeout.
  await new Promise((resolve) => setImmediate(resolve));
  return replayCall({ ...input, ...options, vad: model.createVad() });
}

/** The numbers of the frames that the client did not send as they were. */
function maskedFrames(input: FirstReplyScene, result: ReplayResult): number[] {
  return result.holdMs.flatMap((_ms, f) => {
    const mic = input.mic.subarray(f * 20 * RATE, (f + 1) * 20 * RATE);
    const sent = result.sent.subarray(f * 20 * RATE, (f + 1) * 20 * RATE);
    return mic.some((s, i) => s !== sent[i]) ? [f] : [];
  });
}

/** The ms of speech that a VAD finds in the sent audio. */
async function sentSpeechMs(result: ReplayResult): Promise<number> {
  return (await model.speechProbabilities(result.sent)).filter((p) => p >= 0.5).length * 32;
}

beforeAll(async () => {
  model = await loadReplayVadModel();
}, 30_000);

describe("the first echo of a call", { timeout: 30_000 }, () => {
  // Before the finder, each of these replies stopped for its own echo.
  it.each([
    [3, 300],
    [3, 660],
    [7, 300],
    [16, 660],
    [17, 660],
    [5, 1100],
    [20, 1100],
  ])("does not stop the reply (line %i, delay %i ms)", async (line, delayMs) => {
    const result = await run(firstReplyScene({ line, delayMs }));
    expect(result.stops).toEqual([]);
    expect(Math.abs(result.storedEchoDelayMs! - delayMs)).toBeLessThanOrEqual(30);
  });

  it("masks a burst after a short echo that gave no speech start", async () => {
    const input = firstReplyScene({ line: 4, openParts: [[0, 420], [1500, 1900]] });
    const result = await run(input);
    expect(result.stops).toEqual([]);
    const burst = (REPLY_AT_MS + 660 + 1500) / 20;
    const masked = maskedFrames(input, result).filter((f) => f >= burst && f < burst + 20);
    expect(masked.length).toBeGreaterThanOrEqual(15);
  });
});

describe("a caller in the first reply", { timeout: 30_000 }, () => {
  it("stops the agent, also over the echo", async () => {
    // At 900 ms the client learns the delay, and at 1500 ms it knows it.
    for (const callerAtMs of [900, 1500]) {
      for (const line of [8, 12]) {
        const result = await run(firstReplyScene({ line, echoGain: 0.05, callerAtMs }));
        const label = `line ${line}, caller at ${callerAtMs} ms`;
        expect(result.stops, label).toHaveLength(1);
        const atMs = result.stops[0]!.atMs - REPLY_AT_MS - callerAtMs;
        expect(atMs, label).toBeGreaterThan(0);
        expect(atMs, label).toBeLessThanOrEqual(900);
      }
    }
  });

  it("waits a maximum of 200 ms when the voice agrees with the agent by chance", async () => {
    const waits: number[] = [];
    for (const line of [1, 2, 12]) {
      const input = firstReplyScene({ line, echoGain: 0, callerAtMs: 300 });
      const noTest = await run({ ...input, played: new Float32Array(input.played.length) });
      waits.push((await run(input)).stops[0]!.atMs - noTest.stops[0]!.atMs);
    }
    expect(waits[0]).toBe(0);
    expect(Math.min(...waits.slice(1))).toBeGreaterThan(0);
    expect(Math.max(...waits)).toBeLessThanOrEqual(200);
  });

  it("has no mask and no wait in a call with no echo, also with the delay of an earlier call", async () => {
    for (const line of [1, 19]) {
      const input = firstReplyScene({ line, echoGain: 0, callerAtMs: 700 });
      // With no played audio, no test can find an echo.
      const noTest = await run({ ...input, played: new Float32Array(input.played.length) });
      expect(noTest.stops).toHaveLength(1);
      for (const storedEchoDelayMs of [null, 660]) {
        const result = await run(input, { storedEchoDelayMs });
        expect(result.stops, `${line}`).toEqual(noTest.stops);
        expect(maskedFrames(input, result), `${line}`).toEqual([]);
        expect(Math.max(...result.holdMs), `${line}`).toBe(0);
      }
    }
  });
});

describe("the echo delay of an earlier call", { timeout: 30_000 }, () => {
  it("lets less of the first echo through", async () => {
    const input = firstReplyScene({ line: 16 });
    const first = await run(input);
    const next = await run(input, { storedEchoDelayMs: first.storedEchoDelayMs });
    expect(next.stops).toEqual([]);
    expect(maskedFrames(input, next)[0]!).toBeLessThan(maskedFrames(input, first)[0]!);
    expect(await sentSpeechMs(next)).toBeLessThanOrEqual(await sentSpeechMs(first));
  });

  it("goes away after a call with no echo, and after a change of the devices", async () => {
    const silent = firstReplyScene({ line: 16, echoGain: 0 });
    const replyOf = (ms: number): FirstReplyScene => ({
      ...silent,
      replies: [{ turnId: 1, startMs: REPLY_AT_MS, endMs: REPLY_AT_MS + ms }],
    });
    expect((await run(replyOf(6000), { storedEchoDelayMs: 660 })).storedEchoDelayMs).toBeNull();
    // A call with less than 5 s of agent audio says nothing about the echo.
    const short = replyOf(3000);
    expect((await run(short, { storedEchoDelayMs: 660 })).storedEchoDelayMs).toBe(660);
    const changed = await run(short, { storedEchoDelayMs: 660, deviceChangeAtMs: 500 });
    expect(changed.storedEchoDelayMs).toBeNull();
  });

  it("gives the same call with no storage", async () => {
    const input = firstReplyScene({ line: 7 });
    const withStorage = await run(input);
    const noStorage = await run(input, { hasNoStorage: true });
    expect(noStorage.stops).toEqual(withStorage.stops);
    expect(noStorage.sent).toEqual(withStorage.sent);
    expect(noStorage.storedEchoDelayMs).toBeNull();
  });
});
