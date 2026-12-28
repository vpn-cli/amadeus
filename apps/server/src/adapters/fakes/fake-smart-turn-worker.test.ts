// Tests of the fakes of the Smart Turn worker thread. They run the real worker code on fake ports.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { SmartTurnWorkerReply } from "../turn-detector/smart-turn-worker.js";
import {
  createFakeSmartTurnWorkers,
  FAKE_SMART_TURN_PROBABILITY,
  fakeSmartTurnRunner,
} from "./fake-smart-turn-worker.js";

const DATA = { kind: "smart-turn-worker", modelPath: "D:/fake/model.onnx" } as const;

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

describe("fakeSmartTurnRunner", () => {
  it("has the tensor names of the model and gives the default probability", async () => {
    const runner = fakeSmartTurnRunner();
    expect(runner.inputNames).toEqual(["input_features"]);
    expect(runner.outputNames).toEqual(["logits"]);
    expect(await runner.run(new Float32Array(64000))).toBe(FAKE_SMART_TURN_PROBABILITY);
    expect(runner.runs).toBe(1);
    await runner.release?.();
    expect(runner.releases).toBe(1);
  });

  it("takes a probability, other tensor names and a run that fails", async () => {
    const runner = fakeSmartTurnRunner({ probability: 0.2, inputNames: ["a"], outputNames: ["b"], failAtRun: 2 });
    expect(runner.inputNames).toEqual(["a"]);
    expect(runner.outputNames).toEqual(["b"]);
    expect(await runner.run(new Float32Array(1))).toBe(0.2);
    await expect(runner.run(new Float32Array(1))).rejects.toThrow("fake Smart Turn inference failure at run 2");
    expect(await runner.run(new Float32Array(1))).toBe(0.2);
    expect(runner.runs).toBe(3);
  });

  it("does not import onnxruntime-node", () => {
    const source = readFileSync(fileURLToPath(new URL("./fake-smart-turn-worker.ts", import.meta.url)), "utf8");
    expect(source).not.toMatch(/from\s+["']onnxruntime-node["']|import\(\s*["']onnxruntime-node["']\s*\)/);
  });
});

describe("createFakeSmartTurnWorkers", () => {
  it("each handle runs the real worker code: ready after the load, then a result for each score request", async () => {
    const { createWorker, handles } = createFakeSmartTurnWorkers();
    const handle = createWorker(DATA);
    expect(handles).toEqual([handle]);
    expect(handle.data).toEqual(DATA);
    const replies: SmartTurnWorkerReply[] = [];
    handle.on("message", (reply) => replies.push(reply));
    await vi.waitFor(() => expect(replies).toEqual([{ type: "ready" }]));
    expect(handle.loads).toEqual(["D:/fake/model.onnx"]);
    handle.postMessage({ type: "score", requestId: 3, samples: new Int16Array(320) });
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    expect(replies[1]).toMatchObject({ type: "result", requestId: 3, probability: FAKE_SMART_TURN_PROBABILITY });
    expect(handle.posted).toHaveLength(1);
  });

  it("the default features are zeros and the options give a runner and features", async () => {
    const seen: number[] = [];
    const runner = { ...fakeSmartTurnRunner({ probability: 0.3 }), run: (features: Float32Array) => {
      seen.push(features.length, features[0]!);
      return Promise.resolve(0.3);
    } };
    const plain = createFakeSmartTurnWorkers({ runner });
    const replies: SmartTurnWorkerReply[] = [];
    const handle = plain.createWorker(DATA);
    handle.on("message", (reply) => replies.push(reply));
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    handle.postMessage({ type: "score", requestId: 1, samples: Int16Array.of(5, 6) });
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    expect(seen).toEqual([64000, 0]);

    const custom = createFakeSmartTurnWorkers({ runner, features: () => Float32Array.of(9) });
    const other = custom.createWorker(DATA);
    const otherReplies: SmartTurnWorkerReply[] = [];
    other.on("message", (reply) => otherReplies.push(reply));
    await vi.waitFor(() => expect(otherReplies).toHaveLength(1));
    other.postMessage({ type: "score", requestId: 2, samples: Int16Array.of(1) });
    await vi.waitFor(() => expect(otherReplies).toHaveLength(2));
    expect(seen).toEqual([64000, 0, 1, 9]);
  });

  it("refLog records each ref() and unref() call, and terminate() emits 1 exit", async () => {
    const { createWorker } = createFakeSmartTurnWorkers();
    const handle = createWorker(DATA);
    const exits: number[] = [];
    handle.on("exit", (code) => exits.push(code));
    handle.ref();
    handle.unref();
    expect(handle.refLog).toEqual(["ref", "unref"]);
    expect(await handle.terminate()).toBe(1);
    expect(handle.terminateCalls).toBe(1);
    expect(handle.exited).toBe(true);
    await handle.terminate();
    expect(exits).toEqual([1]);
  });

  it("shutdown releases the runner and the worker exits with the code 0", async () => {
    const runner = fakeSmartTurnRunner();
    const { createWorker } = createFakeSmartTurnWorkers({ runner });
    const handle = createWorker(DATA);
    const exits: number[] = [];
    handle.on("exit", (code) => exits.push(code));
    handle.postMessage({ type: "shutdown" });
    await vi.waitFor(() => expect(exits).toEqual([0]));
    expect(runner.releases).toBe(1);
  });

  it("emitExit emits 1 exit, and no message gets to or from the stopped worker", async () => {
    const runner = fakeSmartTurnRunner();
    const { createWorker } = createFakeSmartTurnWorkers({ runner });
    const handle = createWorker(DATA);
    const replies: SmartTurnWorkerReply[] = [];
    const exits: number[] = [];
    handle.on("message", (reply) => replies.push(reply));
    handle.on("exit", (code) => exits.push(code));
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    handle.postMessage({ type: "score", requestId: 1, samples: new Int16Array(4) });
    handle.emitExit(7);
    handle.emitExit(8);
    handle.postMessage({ type: "score", requestId: 2, samples: new Int16Array(4) });
    await flush();
    expect(exits).toEqual([7]);
    expect(replies).toHaveLength(1);
    expect(runner.runs).toBe(0);
    expect(handle.posted).toHaveLength(2);
  });

  it("emitError emits the error event, then an exit with the code 1", () => {
    const { createWorker } = createFakeSmartTurnWorkers();
    const handle = createWorker(DATA);
    const events: string[] = [];
    handle.on("error", (error) => events.push(`error:${error.message}`));
    handle.on("exit", (code) => events.push(`exit:${code}`));
    handle.emitError(new Error("boom"));
    handle.emitError(new Error("again"));
    expect(events).toEqual(["error:boom", "exit:1"]);
  });

  it("exitAtRun stops the worker at that score request, counted over all workers", async () => {
    const runner = fakeSmartTurnRunner();
    const { createWorker, handles } = createFakeSmartTurnWorkers({ runner, exitAtRun: 2 });
    const first = createWorker(DATA);
    const exits: number[] = [];
    first.on("exit", (code) => exits.push(code));
    await flush();
    first.postMessage({ type: "score", requestId: 1, samples: new Int16Array(4) });
    await flush();
    expect(runner.runs).toBe(1);
    first.postMessage({ type: "score", requestId: 2, samples: new Int16Array(4) });
    await vi.waitFor(() => expect(exits).toEqual([1]));
    expect(runner.runs).toBe(1);
    const second = createWorker(DATA);
    await flush();
    second.postMessage({ type: "score", requestId: 3, samples: new Int16Array(4) });
    await flush();
    expect(second.exited).toBe(false);
    expect(runner.runs).toBe(2);
    expect(handles).toHaveLength(2);
  });
});

describe("the option load of createFakeSmartTurnWorkers", () => {
  /** Starts 1 worker and records its replies and its exit codes. */
  function start(load: (worker: number) => Promise<void>) {
    const { createWorker } = createFakeSmartTurnWorkers({ load });
    const handle = createWorker(DATA);
    const replies: SmartTurnWorkerReply[] = [];
    const exits: number[] = [];
    handle.on("message", (reply) => replies.push(reply));
    handle.on("exit", (code) => exits.push(code));
    return { handle, replies, exits };
  }

  it("ready comes only after the promise resolves", async () => {
    let endLoad!: () => void;
    const { handle, replies } = start(() => new Promise<void>((resolve) => { endLoad = resolve; }));
    await flush();
    expect(handle.loads).toEqual(["D:/fake/model.onnx"]);
    expect(replies).toEqual([]);
    endLoad();
    await flush();
    expect(replies).toEqual([{ type: "ready" }]);
  });

  it("a promise that never settles gives no ready reply, and a score request gets no result", async () => {
    const { handle, replies, exits } = start(() => new Promise<void>(() => undefined));
    handle.postMessage({ type: "score", requestId: 1, samples: new Int16Array(4) });
    await flush();
    expect(replies).toEqual([]);
    expect(exits).toEqual([]);
  });

  it("a rejection gives the load_error reply of the worker code, then the exit", async () => {
    const { replies, exits } = start(() => Promise.reject(new Error("bad model")));
    await flush();
    expect(replies).toEqual([{ type: "load_error", message: "The Smart Turn model did not load: bad model" }]);
    expect(exits).toEqual([0]);
  });

  it("the argument is 1 for the first worker and 2 for the second worker", async () => {
    const numbers: number[] = [];
    const { createWorker } = createFakeSmartTurnWorkers({
      load: (worker) => {
        numbers.push(worker);
        return Promise.resolve();
      },
    });
    createWorker(DATA);
    expect(numbers).toEqual([1]);
    createWorker(DATA);
    expect(numbers).toEqual([1, 2]);
    await flush();
  });
});
