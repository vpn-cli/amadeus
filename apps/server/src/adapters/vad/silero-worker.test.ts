// Locked test of subtask S1 (run 20261225-1128-vadpool). The verifier wrote it before the code.
// The V8 coverage of Vitest measures only the test process, not a worker thread. Thus this file runs
// startSileroWorker in the test process with a fake port (an EventEmitter with postMessage and close).
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseWav } from "@amadeus/audio";
import * as ort from "onnxruntime-node";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SILERO_MODEL_PATH, SileroVadAdapter } from "./silero.js";
import {
  type SileroWorkerData,
  type SileroWorkerReply,
  type SileroWorkerRequest,
  type SileroWorkerRunner,
  startSileroWorker,
} from "./silero-worker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../../../..");
const FIXTURES_DIR = path.join(REPO_ROOT, "fixtures/audio");
const DATA: SileroWorkerData = { kind: "silero-vad-worker", modelPath: "model.onnx" };

/** The fake port of the worker. send() gives a message to the listener of the worker. */
class FakePort extends EventEmitter {
  readonly replies: SileroWorkerReply[] = [];
  readonly log: string[];
  closeCalls = 0;

  constructor(log: string[] = []) {
    super();
    this.log = log;
  }

  postMessage(message: SileroWorkerReply): void {
    this.replies.push(message);
  }

  close(): void {
    this.closeCalls += 1;
    this.log.push("close");
  }

  send(message: SileroWorkerRequest | { readonly type: string }): void {
    this.emit("message", message);
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(find: () => T | undefined, label: string, timeoutMs = 15_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = find();
    if (value !== undefined) return value;
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out: ${label}`);
    await sleep(1);
  }
}

function replyFor(port: FakePort, requestId: number): Promise<SileroWorkerReply> {
  return waitFor(
    () => port.replies.find((reply) => reply.type !== "ready" && reply.requestId === requestId),
    `the reply of request ${requestId}`,
  );
}

async function probabilityFor(port: FakePort, requestId: number): Promise<number> {
  const reply = await replyFor(port, requestId);
  if (reply.type !== "result") throw new Error(`request ${requestId}: ${JSON.stringify(reply)}`);
  return reply.probability;
}

async function sessionsFor(port: FakePort, requestId: number): Promise<number> {
  const reply = await replyFor(port, requestId);
  if (reply.type !== "stats") throw new Error(`request ${requestId}: ${JSON.stringify(reply)}`);
  return reply.sessions;
}

/** A window of 512 samples with values that differ for each k. */
function testWindow(k: number): Float32Array {
  return Float32Array.from({ length: 512 }, (_, i) => (k * 1000 + i) / 1_000_000);
}

interface RunnerCall {
  readonly input: number[];
  readonly inputDims: readonly number[];
  readonly state: number[];
  readonly stateDims: readonly number[];
  readonly srType: string;
  readonly srValue: unknown;
}

/**
 * A fake model. The probability is the first value of the state, and stateN is the state plus 1.
 * Thus the probability of a session is the number of its earlier inferences since its start state.
 */
function countingRunner(log: string[] = [], withRelease = false): SileroWorkerRunner & { readonly calls: RunnerCall[] } {
  const calls: RunnerCall[] = [];
  const runner: SileroWorkerRunner & { readonly calls: RunnerCall[] } = {
    calls,
    run: async ({ input, state, sr }) => {
      const stateData = Array.from(state.data as Float32Array);
      calls.push({
        input: Array.from(input.data as Float32Array),
        inputDims: [...input.dims],
        state: stateData,
        stateDims: [...state.dims],
        srType: sr.type,
        srValue: (sr.data as BigInt64Array)[0],
      });
      return {
        output: new ort.Tensor("float32", Float32Array.from([stateData[0] ?? -1]), [1, 1]),
        stateN: new ort.Tensor("float32", Float32Array.from(stateData.map((value) => value + 1)), [2, 1, 128]),
      };
    },
  };
  if (withRelease) {
    return {
      ...runner,
      calls,
      release: vi.fn(async () => {
        log.push("release");
      }),
    };
  }
  return runner;
}

function windowsOf(relativePath: string): Float32Array[] {
  const wav = parseWav(new Uint8Array(readFileSync(path.join(FIXTURES_DIR, relativePath))));
  const windows: Float32Array[] = [];
  for (let start = 0; start + 512 <= wav.samples.length; start += 512) {
    const window = new Float32Array(512);
    for (let i = 0; i < 512; i += 1) window[i] = (wav.samples[start + i] ?? 0) / 32768;
    windows.push(window);
  }
  return windows;
}

describe("startSileroWorker", () => {
  it("starts nothing when the main thread imports the file", async () => {
    const create = vi.spyOn(ort.InferenceSession, "create");
    try {
      vi.resetModules();
      const module = await import("./silero-worker.js");
      await sleep(20);
      expect(typeof module.startSileroWorker).toBe("function");
      expect(create).not.toHaveBeenCalled();
    } finally {
      create.mockRestore();
    }
  });

  it("posts ready, then gives the same probabilities as the main thread for speech-normal.wav", async () => {
    const windows = windowsOf("speech-normal.wav");
    const main = await new SileroVadAdapter().open();
    const expected: number[] = [];
    for (const window of windows) expected.push(await main.probability(window));
    await main.close();

    const port = new FakePort();
    // The default loader: the real ONNX model of the repo.
    await startSileroWorker(port, { kind: "silero-vad-worker", modelPath: DEFAULT_SILERO_MODEL_PATH });
    expect(port.replies).toEqual([{ type: "ready" }]);

    windows.forEach((window, i) => port.send({ type: "infer", requestId: i + 1, sessionId: 7, window: Float32Array.from(window) }));
    const actual: number[] = [];
    for (let i = 0; i < windows.length; i += 1) actual.push(await probabilityFor(port, i + 1));
    expect(actual).toEqual(expected);
    // One reply for each request, in the sequence of the requests (rule W4).
    expect(port.replies.slice(1).map((reply) => (reply.type === "ready" ? -1 : reply.requestId))).toEqual(
      windows.map((_, i) => i + 1),
    );

    port.send({ type: "shutdown" });
    await waitFor(() => (port.closeCalls === 1 ? true : undefined), "the close of the port");
  }, 30_000);

  it("keeps one state for each session, and close removes it", async () => {
    const runner = countingRunner();
    const loadedPaths: string[] = [];
    const loadModel = vi.fn(async (modelPath: string) => {
      loadedPaths.push(modelPath);
      return runner;
    });
    const port = new FakePort();
    await startSileroWorker(port, DATA, loadModel);
    expect(loadModel).toHaveBeenCalledTimes(1);
    expect(loadedPaths).toEqual(["model.onnx"]);
    expect(port.replies).toEqual([{ type: "ready" }]);

    port.send({ type: "infer", requestId: 1, sessionId: 1, window: testWindow(1) });
    port.send({ type: "infer", requestId: 2, sessionId: 2, window: testWindow(2) });
    port.send({ type: "infer", requestId: 3, sessionId: 1, window: testWindow(3) });
    port.send({ type: "infer", requestId: 4, sessionId: 1, window: testWindow(4) });
    port.send({ type: "infer", requestId: 5, sessionId: 2, window: testWindow(5) });
    port.send({ type: "stats", requestId: 6 });
    expect(await probabilityFor(port, 1)).toBe(0);
    expect(await probabilityFor(port, 2)).toBe(0);
    expect(await probabilityFor(port, 3)).toBe(1);
    expect(await probabilityFor(port, 4)).toBe(2);
    expect(await probabilityFor(port, 5)).toBe(1);
    expect(await sessionsFor(port, 6)).toBe(2);

    // The start state: zeros of dims [2,1,128], and an input of 64 zeros plus the window (rule W5).
    const first = runner.calls[0]!;
    expect(first.stateDims).toEqual([2, 1, 128]);
    expect(first.state).toEqual(new Array(256).fill(0));
    expect(first.inputDims).toEqual([1, 576]);
    expect(first.input.slice(0, 64)).toEqual(new Array(64).fill(0));
    expect(first.input.slice(64)).toEqual(Array.from(testWindow(1)));
    expect(first.srType).toBe("int64");
    expect(first.srValue).toBe(16000n);
    // The context of session 1 is the last 64 samples of its previous input, not of session 2.
    const thirdCall = runner.calls[2]!;
    expect(thirdCall.input.slice(0, 64)).toEqual(first.input.slice(512));
    expect(thirdCall.input.slice(64)).toEqual(Array.from(testWindow(3)));

    port.send({ type: "close", sessionId: 1 });
    port.send({ type: "stats", requestId: 7 });
    expect(await sessionsFor(port, 7)).toBe(1);
    // After close, a new infer of the same sessionId starts at the start state again.
    port.send({ type: "infer", requestId: 8, sessionId: 1, window: testWindow(8) });
    expect(await probabilityFor(port, 8)).toBe(0);
    port.send({ type: "stats", requestId: 9 });
    expect(await sessionsFor(port, 9)).toBe(2);

    port.send({ type: "shutdown" });
    await waitFor(() => (port.closeCalls === 1 ? true : undefined), "the close of the port");
  });

  it("gives the start state again after reset", async () => {
    const runner = countingRunner();
    const port = new FakePort();
    await startSileroWorker(port, DATA, async () => runner);
    for (let k = 1; k <= 3; k += 1) port.send({ type: "infer", requestId: k, sessionId: 4, window: testWindow(k) });
    expect([await probabilityFor(port, 1), await probabilityFor(port, 2), await probabilityFor(port, 3)]).toEqual([0, 1, 2]);

    port.send({ type: "reset", sessionId: 4 });
    port.send({ type: "infer", requestId: 4, sessionId: 4, window: testWindow(4) });
    expect(await probabilityFor(port, 4)).toBe(0);
    const afterReset = runner.calls[3]!;
    expect(afterReset.state).toEqual(new Array(256).fill(0));
    expect(afterReset.input.slice(0, 64)).toEqual(new Array(64).fill(0));

    port.send({ type: "shutdown" });
    await waitFor(() => (port.closeCalls === 1 ? true : undefined), "the close of the port");
  });

  it("releases the model and closes the port on shutdown, and ignores later messages", async () => {
    const log: string[] = [];
    const runner = countingRunner(log, true);
    const port = new FakePort(log);
    await startSileroWorker(port, DATA, async () => runner);

    port.send({ type: "infer", requestId: 1, sessionId: 1, window: testWindow(1) });
    port.send({ type: "shutdown" });
    await waitFor(() => (port.closeCalls === 1 ? true : undefined), "the close of the port");
    // The request before the shutdown got its reply. The shutdown gives no reply (rule W7).
    expect(port.replies.map((reply) => reply.type)).toEqual(["ready", "result"]);
    expect(runner.release).toHaveBeenCalledTimes(1);
    expect(log).toEqual(["release", "close"]);

    port.send({ type: "infer", requestId: 2, sessionId: 1, window: testWindow(2) });
    port.send({ type: "stats", requestId: 3 });
    port.send({ type: "shutdown" });
    await sleep(50);
    expect(port.replies).toHaveLength(2);
    expect(runner.calls).toHaveLength(1);
    expect(runner.release).toHaveBeenCalledTimes(1);
    expect(port.closeCalls).toBe(1);
  });

  it("throws for a message with an unknown type", async () => {
    const port = new FakePort();
    await startSileroWorker(port, DATA, async () => countingRunner());
    expect(() => port.send({ type: "bogus" })).toThrow(Error);
    expect(port.replies).toEqual([{ type: "ready" }]);
  });

  it("rejects when the model does not load, and posts nothing", async () => {
    const port = new FakePort();
    await expect(
      startSileroWorker(port, DATA, async () => {
        throw new Error("model file is damaged");
      }),
    ).rejects.toThrow();
    expect(port.replies).toEqual([]);
    expect(port.listenerCount("message")).toBe(0);
    expect(port.closeCalls).toBe(0);
  });

  it("replies vad_inference_error when run() throws, and vad_unexpected_output when an output is absent", async () => {
    let call = 0;
    const states: number[][] = [];
    const runner: SileroWorkerRunner = {
      run: async ({ state }) => {
        call += 1;
        const stateData = Array.from(state.data as Float32Array);
        states.push(stateData);
        const stateN = new ort.Tensor("float32", Float32Array.from(stateData.map((value) => value + 1)), [2, 1, 128]);
        const output = new ort.Tensor("float32", Float32Array.from([stateData[0] ?? -1]), [1, 1]);
        if (call === 1) throw new Error("ort_boom");
        if (call === 3) return { stateN };
        if (call === 4) return { output };
        return { output, stateN };
      },
    };
    const port = new FakePort();
    await startSileroWorker(port, DATA, async () => runner);
    for (let k = 1; k <= 4; k += 1) port.send({ type: "infer", requestId: k, sessionId: 3, window: testWindow(k) });

    expect(await replyFor(port, 1)).toEqual({ type: "error", requestId: 1, code: "vad_inference_error", message: "ort_boom" });
    // The state did not change after the error of run(): the second call has the start state.
    expect(await replyFor(port, 2)).toEqual({ type: "result", requestId: 2, probability: 0 });
    expect(states[1]).toEqual(new Array(256).fill(0));
    for (const requestId of [3, 4]) {
      const reply = await replyFor(port, requestId);
      expect(reply).toMatchObject({ type: "error", requestId, code: "vad_unexpected_output" });
      expect(reply.type === "error" ? typeof reply.message : "none").toBe("string");
    }
    port.send({ type: "shutdown" });
    await waitFor(() => (port.closeCalls === 1 ? true : undefined), "the close of the port");
  });
});
