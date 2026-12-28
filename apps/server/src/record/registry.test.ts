import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CallRecordManifest,
  RecordStream,
  RecordWriter,
} from "./call-recorder.js";
import { CallRecordRegistry } from "./registry.js";

const ID_A = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const ID_B = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true });
  }
});

async function flush(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** A fake writer that holds each append until release(). */
function createHoldWriter() {
  const appends: Array<{ readonly stream: RecordStream; readonly bytes: Uint8Array }> = [];
  const manifests: CallRecordManifest[] = [];
  const waiting: Array<() => void> = [];
  let released = false;
  const writer: RecordWriter = {
    append: vi.fn((stream: RecordStream, pcm: Uint8Array): Promise<void> => {
      appends.push({ stream, bytes: pcm });
      if (released) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        waiting.push(resolve);
      });
    }),
    finalize: vi.fn(async (manifest: CallRecordManifest): Promise<void> => {
      manifests.push(manifest);
    }),
  };
  return {
    writer,
    appends,
    manifests,
    release(): void {
      released = true;
      for (const resolve of waiting.splice(0)) {
        resolve();
      }
    },
  };
}

function frame(byteLength: number, value: number): Uint8Array {
  return new Uint8Array(byteLength).fill(value);
}

describe("CallRecordRegistry", () => {
  it("closeAll ends each open recorder and waits for its files", async () => {
    const writers = new Map<string, ReturnType<typeof createHoldWriter>>();
    const createWriter = vi.fn((sessionId: string) => {
      const w = createHoldWriter();
      writers.set(sessionId, w);
      return w.writer;
    });
    const log = { error: vi.fn() };
    const registry = new CallRecordRegistry({ dir: os.tmpdir(), log, createWriter });

    // closeAll with no open recorder resolves.
    await expect(registry.closeAll()).resolves.toBeUndefined();

    const a = registry.create(ID_A);
    const b = registry.create(ID_B);
    expect(createWriter).toHaveBeenCalledTimes(2);
    expect(createWriter).toHaveBeenNthCalledWith(1, ID_A);
    expect(createWriter).toHaveBeenNthCalledWith(2, ID_B);
    expect(registry.openCount).toBe(2);

    a.micFrame(0, frame(640, 1));
    a.micFrame(1, frame(640, 2));
    b.micFrame(0, frame(640, 3));
    b.end("user_end_call");

    let done = false;
    const closing = registry.closeAll().then(() => {
      done = true;
    });
    await flush();
    // The writers hold the appends, so closeAll waits.
    expect(done).toBe(false);
    expect(registry.openCount).toBe(2);
    expect(writers.get(ID_A)!.writer.finalize).not.toHaveBeenCalled();

    writers.get(ID_A)!.release();
    writers.get(ID_B)!.release();
    await closing;
    expect(done).toBe(true);
    expect(registry.openCount).toBe(0);

    const manifestA = writers.get(ID_A)!.manifests;
    const manifestB = writers.get(ID_B)!.manifests;
    expect(manifestA).toHaveLength(1);
    expect(manifestA[0]!.end_reason).toBe("server_shutdown");
    expect(manifestA[0]!.mic.bytes).toBe(1280);
    // A recorder that has ended keeps its end reason.
    expect(manifestB).toHaveLength(1);
    expect(manifestB[0]!.end_reason).toBe("user_end_call");
    expect(log.error).not.toHaveBeenCalled();

    // With no createWriter, the registry writes the files to its folder.
    const dir = await mkdtemp(path.join(os.tmpdir(), "callrec-registry-"));
    dirs.push(dir);
    const fileRegistry = new CallRecordRegistry({ dir: path.join(dir, "rec"), log });
    const recorder = fileRegistry.create(ID_A);
    recorder.micFrame(0, frame(640, 4));
    recorder.agentFrame(1, frame(960, 5));
    expect(fileRegistry.openCount).toBe(1);
    await fileRegistry.closeAll();
    // Directly after closeAll resolves, the 3 files are there.
    expect((await readdir(path.join(dir, "rec"))).sort()).toEqual(
      [`${ID_A}.agent.wav`, `${ID_A}.json`, `${ID_A}.mic.wav`].sort(),
    );
    expect(fileRegistry.openCount).toBe(0);

    // closeAll never rejects, also when finalize fails.
    const failing = new CallRecordRegistry({
      dir: os.tmpdir(),
      log,
      createWriter: () => ({
        append: async () => {},
        finalize: async () => {
          throw new Error("finalize failed");
        },
      }),
    });
    failing.create(ID_B).micFrame(0, frame(640, 6));
    await expect(failing.closeAll()).resolves.toBeUndefined();
    expect(failing.openCount).toBe(0);
  });

  it("drops a recorder from the open set when it is closed", async () => {
    const holds: Array<ReturnType<typeof createHoldWriter>> = [];
    const log = { error: vi.fn() };
    const registry = new CallRecordRegistry({
      dir: os.tmpdir(),
      log,
      maxQueueBytes: 1000,
      createWriter: () => {
        const w = createHoldWriter();
        holds.push(w);
        return w.writer;
      },
    });
    const a = registry.create(ID_A);
    const b = registry.create(ID_B);
    expect(registry.openCount).toBe(2);

    a.micFrame(0, frame(640, 1));
    a.end("ws_drop");
    await flush();
    // The recorder stays in the open set until its closed promise resolves.
    expect(registry.openCount).toBe(2);

    holds[0]!.release();
    await a.closed;
    await flush();
    expect(registry.openCount).toBe(1);

    // The registry gives its log and maxQueueBytes to each recorder.
    b.micFrame(0, frame(640, 2));
    b.micFrame(1, frame(640, 3));
    expect(b.stopReason).toBe("queue_overflow");
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: ID_B, maxQueueBytes: 1000 }),
      "call_record_queue_overflow",
    );

    holds[1]!.release();
    b.end(null);
    await b.closed;
    await flush();
    expect(registry.openCount).toBe(0);
    expect(holds[1]!.manifests[0]!.status).toBe("truncated");
  });

  it("openSessionIds lists the open recorders in create order and drops a closed recorder", async () => {
    const holds: Array<ReturnType<typeof createHoldWriter>> = [];
    const log = { error: vi.fn() };
    const registry = new CallRecordRegistry({
      dir: os.tmpdir(),
      log,
      createWriter: () => {
        const w = createHoldWriter();
        holds.push(w);
        return w.writer;
      },
    });
    expect(registry.openSessionIds()).toEqual([]);

    const a = registry.create(ID_A);
    const b = registry.create(ID_B);
    expect(registry.openSessionIds()).toEqual([ID_A, ID_B]);

    a.micFrame(0, frame(640, 1));
    a.end("user_end_call");
    await flush();
    // The recorder stays open until its closed promise resolves.
    expect(registry.openSessionIds()).toEqual([ID_A, ID_B]);

    holds[0]!.release();
    await a.closed;
    await flush();
    expect(registry.openSessionIds()).toEqual([ID_B]);

    holds[1]!.release();
    b.end(null);
    await b.closed;
    await flush();
    expect(registry.openSessionIds()).toEqual([]);
    expect(log.error).not.toHaveBeenCalled();
  });
});
