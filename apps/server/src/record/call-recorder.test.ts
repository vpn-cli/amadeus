import { CallRecordManifestSchema } from "@amadeus/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CallRecorder,
  callRecordFileNames,
  type CallRecordManifest,
  type RecordStream,
  type RecordWriter,
} from "./call-recorder.js";

const SESSION_ID = "0b7c6a52-3f0e-4c1e-9d55-6f1d2a9e8b11";

interface AppendCall {
  readonly stream: RecordStream;
  readonly bytes: Uint8Array;
}

/** Lets each pending promise and each setImmediate callback run. */
async function flush(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/**
 * A fake writer that holds each `append` until the test calls `release()`.
 * After `release()`, each later `append` resolves at once.
 * It keeps the reference of each `pcm` that it gets (no copy).
 */
function createHoldWriter() {
  const appends: AppendCall[] = [];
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
      receive(manifest);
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

/** A fake writer that gives a deferred promise for each `append`. The test resolves them one at a time. */
function createStepWriter() {
  const appends: AppendCall[] = [];
  const resolvers: Array<() => void> = [];
  const manifests: CallRecordManifest[] = [];
  const writer: RecordWriter = {
    append: vi.fn((stream: RecordStream, pcm: Uint8Array): Promise<void> => {
      appends.push({ stream, bytes: pcm });
      return new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
    }),
    finalize: vi.fn(async (manifest: CallRecordManifest): Promise<void> => {
      receive(manifest);
      manifests.push(manifest);
    }),
  };
  return { writer, appends, resolvers, manifests };
}

/** Each manifest that a fake writer of this file got. afterEach parses each one with the schema. */
const receivedManifests: CallRecordManifest[] = [];

function receive(manifest: CallRecordManifest): void {
  receivedManifests.push(manifest);
}

// A finalize that throws does not fail the test (the recorder only logs it), so the schema
// check is here, outside finalize.
afterEach(() => {
  for (const manifest of receivedManifests.splice(0)) {
    expect(CallRecordManifestSchema.parse(JSON.parse(JSON.stringify(manifest)))).toEqual(manifest);
  }
});

function createLog() {
  return { error: vi.fn() };
}

function frame(byteLength: number, value: number): Uint8Array {
  return new Uint8Array(byteLength).fill(value);
}

describe("CallRecorder", () => {
  it("frame calls return before a slow writer completes a write", async () => {
    const w = createHoldWriter();
    const log = createLog();
    const recorder = new CallRecorder({ sessionId: SESSION_ID, writer: w.writer, log });

    for (let seq = 0; seq < 100; seq += 1) {
      const result: unknown = recorder.micFrame(seq, frame(640, seq % 256));
      expect(result).toBeUndefined();
    }
    await flush();

    // The first append does not resolve, so the other 99 chunks wait in the queue.
    expect(w.writer.append).toHaveBeenCalledTimes(1);
    expect(recorder.queuedBytes).toBe(64000);
    expect(recorder.stopReason).toBeNull();
    expect(w.writer.finalize).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();

    // An agent frame also returns while the writer waits.
    const agentResult: unknown = recorder.agentFrame(1, frame(960, 7));
    expect(agentResult).toBeUndefined();
    await flush();
    expect(w.writer.append).toHaveBeenCalledTimes(1);
    expect(recorder.queuedBytes).toBe(64960);

    w.release();
    recorder.end("user_end_call");
    await recorder.closed;
    expect(w.appends).toHaveLength(101);
    expect(recorder.queuedBytes).toBe(0);
    expect(w.manifests).toHaveLength(1);
    expect(w.manifests[0]!.mic.bytes).toBe(64000);
    expect(w.manifests[0]!.agent.bytes).toBe(960);
  });

  it("writes each chunk one time in the sequence of the calls", async () => {
    const w = createStepWriter();
    const log = createLog();
    const recorder = new CallRecorder({ sessionId: SESSION_ID, writer: w.writer, log });

    recorder.micFrame(0, frame(640, 1));
    recorder.agentFrame(1, frame(960, 2));
    recorder.micFrame(1, frame(640, 3));
    recorder.micFrame(2, new Uint8Array(0)); // 0 bytes: no chunk
    recorder.agentFrame(1, frame(480, 4));
    recorder.micFrame(3, frame(640, 5));
    expect(recorder.queuedBytes).toBe(640 + 960 + 640 + 480 + 640);

    const expected: Array<[RecordStream, number, number]> = [
      ["mic", 640, 1],
      ["agent", 960, 2],
      ["mic", 640, 3],
      ["agent", 480, 4],
      ["mic", 640, 5],
    ];
    let remaining = 640 + 960 + 640 + 480 + 640;
    for (let i = 0; i < expected.length; i += 1) {
      await flush();
      // The loop waits for each append before the next call.
      expect(w.writer.append).toHaveBeenCalledTimes(i + 1);
      // A chunk stays in queuedBytes until its append resolves.
      expect(recorder.queuedBytes).toBe(remaining);
      remaining -= expected[i]![1];
      w.resolvers[i]!();
    }
    await flush();
    expect(recorder.queuedBytes).toBe(0);
    expect(w.writer.append).toHaveBeenCalledTimes(5);

    expect(
      w.appends.map((a) => [a.stream, a.bytes.byteLength, a.bytes[0]]),
    ).toEqual(expected);
    for (const a of w.appends) {
      expect(a.bytes.every((b) => b === a.bytes[0])).toBe(true);
    }

    recorder.end(null);
    await recorder.closed;
    expect(w.writer.append).toHaveBeenCalledTimes(5);
    expect(w.manifests).toHaveLength(1);
    expect(w.manifests[0]!.mic.bytes).toBe(1920);
    expect(w.manifests[0]!.agent.bytes).toBe(1440);
    expect(w.manifests[0]!.end_reason).toBeNull();
    expect(log.error).not.toHaveBeenCalled();
  });

  it("copies the bytes of each frame", async () => {
    const w = createHoldWriter();
    const log = createLog();
    const recorder = new CallRecorder({ sessionId: SESSION_ID, writer: w.writer, log });

    const mic = frame(640, 1);
    recorder.micFrame(0, mic);
    mic.fill(2);
    recorder.micFrame(1, mic);
    mic.fill(3);

    const agent = frame(960, 10);
    recorder.agentFrame(1, agent);
    agent.fill(11);
    recorder.agentFrame(1, agent);
    agent.fill(12);

    w.release();
    recorder.end("user_end_call");
    await recorder.closed;

    expect(w.appends.map((a) => a.stream)).toEqual(["mic", "mic", "agent", "agent"]);
    expect(w.appends[0]!.bytes).toEqual(frame(640, 1));
    expect(w.appends[1]!.bytes).toEqual(frame(640, 2));
    expect(w.appends[2]!.bytes).toEqual(frame(960, 10));
    expect(w.appends[3]!.bytes).toEqual(frame(960, 11));
  });

  it("stops at the queue bound with one error log", async () => {
    const w = createHoldWriter();
    const log = createLog();
    const recorder = new CallRecorder({
      sessionId: SESSION_ID,
      writer: w.writer,
      log,
      maxQueueBytes: 1000,
    });

    // Frame 0 goes to the queue (640 B). Frame 1 is above the bound: the record stops.
    for (let seq = 0; seq < 52; seq += 1) {
      recorder.micFrame(seq, frame(640, seq + 1));
    }
    await flush();

    expect(recorder.stopReason).toBe("queue_overflow");
    // The chunks after the bound do not go to the queue or to the writer.
    expect(recorder.queuedBytes).toBe(640);
    expect(w.writer.append).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: SESSION_ID,
        maxQueueBytes: 1000,
        queuedBytes: 640,
      }),
      "call_record_queue_overflow",
    );

    // The call continues: the later calls return and do nothing.
    recorder.micFrame(52, frame(640, 9));
    recorder.agentFrame(1, frame(960, 9));
    recorder.userSpeechStart(1, 0);
    recorder.userSpeechEnd(1, 10);
    recorder.playback(1, 20, false);
    await flush();
    expect(recorder.queuedBytes).toBe(640);
    expect(w.writer.append).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledTimes(1);

    w.release();
    recorder.end("user_end_call");
    await recorder.closed;

    expect(w.writer.append).toHaveBeenCalledTimes(1);
    expect(w.appends[0]!.bytes).toEqual(frame(640, 1));
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(w.manifests).toHaveLength(1);
    const manifest = w.manifests[0]!;
    expect(manifest.status).toBe("truncated");
    expect(manifest.stop_reason).toBe("queue_overflow");
    expect(manifest.end_reason).toBe("user_end_call");
    expect(manifest.mic.bytes).toBe(640);
    expect(manifest.mic.duration_ms).toBe(20);
    expect(manifest.agent.bytes).toBe(0);
    expect(manifest.turns).toEqual([]);
  });

  it("stops after a write error with one error log", async () => {
    const appends: AppendCall[] = [];
    const manifests: CallRecordManifest[] = [];
    const failure = new Error("disk full");
    const writer: RecordWriter = {
      append: vi.fn((stream: RecordStream, pcm: Uint8Array): Promise<void> => {
        appends.push({ stream, bytes: pcm });
        return appends.length === 2 ? Promise.reject(failure) : Promise.resolve();
      }),
      finalize: vi.fn(async (manifest: CallRecordManifest): Promise<void> => {
        receive(manifest);
        manifests.push(manifest);
      }),
    };
    const log = createLog();
    const recorder = new CallRecorder({ sessionId: SESSION_ID, writer, log });

    recorder.micFrame(0, frame(640, 1));
    recorder.micFrame(1, frame(640, 2));
    recorder.micFrame(2, frame(640, 3));
    await flush();

    expect(recorder.stopReason).toBe("write_error");
    expect(recorder.queuedBytes).toBe(0);
    expect(writer.append).toHaveBeenCalledTimes(2);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: SESSION_ID, err: failure }),
      "call_record_write_failed",
    );

    recorder.micFrame(3, frame(640, 4));
    recorder.agentFrame(1, frame(960, 5));
    await flush();
    expect(writer.append).toHaveBeenCalledTimes(2);
    expect(recorder.queuedBytes).toBe(0);
    expect(log.error).toHaveBeenCalledTimes(1);

    recorder.end("ws_drop");
    await recorder.closed;
    expect(manifests).toHaveLength(1);
    expect(manifests[0]!.status).toBe("truncated");
    expect(manifests[0]!.stop_reason).toBe("write_error");
    expect(manifests[0]!.end_reason).toBe("ws_drop");
    expect(manifests[0]!.mic.bytes).toBe(640);
    expect(log.error).toHaveBeenCalledTimes(1);

    // A writer that throws (no promise) gives the same stop, and the frame call does not throw.
    const throwingLog = createLog();
    const throwing = new CallRecorder({
      sessionId: SESSION_ID,
      writer: {
        append: () => {
          throw new Error("sync failure");
        },
        finalize: async (manifest: CallRecordManifest) => {
          receive(manifest);
        },
      },
      log: throwingLog,
    });
    throwing.micFrame(0, frame(640, 1));
    throwing.micFrame(1, frame(640, 2));
    await flush();
    expect(throwing.stopReason).toBe("write_error");
    expect(throwing.queuedBytes).toBe(0);
    expect(throwingLog.error).toHaveBeenCalledTimes(1);
    expect(throwingLog.error).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: SESSION_ID }),
      "call_record_write_failed",
    );
    throwing.end(null);
    await throwing.closed;
  });

  it("end waits for the queued writes and calls finalize one time", async () => {
    const w = createHoldWriter();
    const log = createLog();
    const recorder = new CallRecorder({ sessionId: SESSION_ID, writer: w.writer, log });

    recorder.micFrame(0, frame(640, 1));
    recorder.micFrame(1, frame(640, 2));
    recorder.agentFrame(1, frame(960, 3));
    await flush();
    // Before end, the recorder never calls finalize.
    expect(w.writer.finalize).not.toHaveBeenCalled();

    let closed = false;
    void recorder.closed.then(() => {
      closed = true;
    });

    recorder.end("user_end_call");
    recorder.end("ws_drop");
    // After end, the other port methods do nothing.
    recorder.micFrame(2, frame(640, 4));
    recorder.agentFrame(2, frame(960, 5));
    recorder.userSpeechStart(2, 0);
    await flush();

    // The queue is not empty: no finalize yet.
    expect(w.writer.finalize).not.toHaveBeenCalled();
    expect(closed).toBe(false);
    expect(w.writer.append).toHaveBeenCalledTimes(1);

    w.release();
    await recorder.closed;
    expect(closed).toBe(true);

    expect(w.writer.append).toHaveBeenCalledTimes(3);
    expect(w.appends.map((a) => [a.stream, a.bytes[0]])).toEqual([
      ["mic", 1],
      ["mic", 2],
      ["agent", 3],
    ]);
    expect(w.writer.finalize).toHaveBeenCalledTimes(1);
    const manifest = w.manifests[0]!;
    expect(manifest.end_reason).toBe("user_end_call");
    expect(manifest.status).toBe("complete");
    expect(manifest.stop_reason).toBeNull();
    expect(manifest.mic.bytes).toBe(1280);
    expect(manifest.agent.bytes).toBe(960);

    recorder.end("server_shutdown");
    await flush();
    expect(w.writer.finalize).toHaveBeenCalledTimes(1);
    expect(log.error).not.toHaveBeenCalled();

    // A recorder with no audio also calls finalize one time at end.
    const empty = createHoldWriter();
    const emptyRecorder = new CallRecorder({ sessionId: SESSION_ID, writer: empty.writer, log });
    emptyRecorder.end("server_shutdown");
    await emptyRecorder.closed;
    expect(empty.writer.append).not.toHaveBeenCalled();
    expect(empty.writer.finalize).toHaveBeenCalledTimes(1);
    expect(empty.manifests[0]!.end_reason).toBe("server_shutdown");
    expect(empty.manifests[0]!.mic.bytes).toBe(0);
    expect(empty.manifests[0]!.turns).toEqual([]);
  });

  it("gives the offsets of each turn in the manifest", async () => {
    expect(callRecordFileNames(SESSION_ID)).toEqual({
      mic: `${SESSION_ID}.mic.wav`,
      agent: `${SESSION_ID}.agent.wav`,
      manifest: `${SESSION_ID}.json`,
    });

    const w = createHoldWriter();
    w.release();
    const log = createLog();
    const recorder = new CallRecorder({ sessionId: SESSION_ID, writer: w.writer, log });

    for (let seq = 0; seq < 100; seq += 1) {
      recorder.micFrame(seq, frame(640, seq % 256));
    }
    recorder.userSpeechStart(1, 5);
    recorder.userSpeechEnd(1, 24);
    for (let i = 0; i < 5; i += 1) {
      recorder.agentFrame(1, frame(960, i + 1));
    }
    for (let i = 0; i < 2; i += 1) {
      recorder.agentFrame(2, frame(960, i + 10));
    }
    recorder.playback(1, 80, true);
    recorder.end("user_end_call");
    await recorder.closed;

    expect(w.manifests).toHaveLength(1);
    expect(w.manifests[0]).toEqual({
      version: 1,
      session_id: SESSION_ID,
      status: "complete",
      stop_reason: null,
      end_reason: "user_end_call",
      mic: {
        file: `${SESSION_ID}.mic.wav`,
        sample_rate: 16000,
        channels: 1,
        bytes: 64000,
        duration_ms: 2000,
      },
      agent: {
        file: `${SESSION_ID}.agent.wav`,
        sample_rate: 24000,
        channels: 1,
        bytes: 6720,
        duration_ms: 140,
      },
      turns: [
        {
          turn_id: 1,
          mic: { start_ms: 100, end_ms: 500 },
          agent: { start_ms: 0, end_ms: 100 },
          played_ms: 80,
          interrupted: true,
          agent_at_mic_ms: 2000,
        },
        {
          turn_id: 2,
          mic: null,
          agent: { start_ms: 100, end_ms: 140 },
          played_ms: null,
          interrupted: false,
          agent_at_mic_ms: 2000,
        },
      ],
    });

    // R9 and R11: a turn with no userSpeechEnd ends at mic.duration_ms, each offset stays
    // inside its file, and a userSpeechEnd with no userSpeechStart does nothing.
    const w2 = createHoldWriter();
    w2.release();
    const second = new CallRecorder({ sessionId: SESSION_ID, writer: w2.writer, log });
    for (let seq = 0; seq < 50; seq += 1) {
      second.micFrame(seq, frame(640, 1));
    }
    second.userSpeechEnd(4, 10);
    second.userSpeechStart(3, 90);
    second.userSpeechStart(5, 20);
    second.userSpeechStart(5, 10);
    second.userSpeechEnd(5, 30);
    second.userSpeechEnd(5, 29);
    second.end(null);
    await second.closed;
    expect(w2.manifests[0]!.mic.duration_ms).toBe(1000);
    expect(w2.manifests[0]!.turns).toEqual([
      {
        turn_id: 3,
        mic: { start_ms: 1000, end_ms: 1000 },
        agent: null,
        played_ms: null,
        interrupted: false,
        agent_at_mic_ms: null,
      },
      {
        turn_id: 5,
        mic: { start_ms: 200, end_ms: 620 },
        agent: null,
        played_ms: null,
        interrupted: false,
        agent_at_mic_ms: null,
      },
    ]);
    expect(log.error).not.toHaveBeenCalled();
  });

  it("keeps the first playback report of a turn and ignores a turn with no agent audio", async () => {
    const w = createHoldWriter();
    w.release();
    const log = createLog();
    const recorder = new CallRecorder({ sessionId: SESSION_ID, writer: w.writer, log });

    // Turn 3: a report before its first agent frame does nothing.
    recorder.playback(3, 999, false);
    recorder.agentFrame(1, frame(960, 1));
    recorder.playback(1, 50, false);
    recorder.playback(1, 70, true);
    // Turn 2 has no agent audio: the report does nothing and the turn gets no entry.
    recorder.playback(2, 30, true);
    recorder.agentFrame(3, frame(960, 2));
    recorder.agentFrame(4, frame(960, 3));
    recorder.playback(3, 40, true);
    recorder.end("user_end_call");
    await recorder.closed;

    const turns = w.manifests[0]!.turns;
    expect(turns.map((t) => t.turn_id)).toEqual([1, 3, 4]);
    expect(turns[0]).toMatchObject({ turn_id: 1, played_ms: 50, interrupted: false });
    expect(turns[1]).toMatchObject({ turn_id: 3, played_ms: 40, interrupted: true });
    expect(turns[2]).toMatchObject({ turn_id: 4, played_ms: null, interrupted: false });
    expect(turns[1]!.agent).toEqual({ start_ms: 20, end_ms: 40 });
  });

  it("resolves closed when finalize fails", async () => {
    const failure = new Error("rename failed");
    const log = createLog();
    const recorder = new CallRecorder({
      sessionId: SESSION_ID,
      writer: {
        append: async () => {},
        finalize: vi.fn(async (manifest: CallRecordManifest) => {
          receive(manifest);
          throw failure;
        }),
      },
      log,
    });
    recorder.micFrame(0, frame(640, 1));
    recorder.end("user_end_call");
    await expect(recorder.closed).resolves.toBeUndefined();
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: SESSION_ID, err: failure }),
      "call_record_finalize_failed",
    );

    // A finalize that throws (no promise) also resolves closed.
    const syncLog = createLog();
    const syncRecorder = new CallRecorder({
      sessionId: SESSION_ID,
      writer: {
        append: async () => {},
        finalize: (manifest: CallRecordManifest) => {
          receive(manifest);
          throw failure;
        },
      },
      log: syncLog,
    });
    syncRecorder.end(null);
    await expect(syncRecorder.closed).resolves.toBeUndefined();
    expect(syncLog.error).toHaveBeenCalledTimes(1);
    expect(syncLog.error).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: SESSION_ID }),
      "call_record_finalize_failed",
    );
  });

  // agent_at_mic_ms: the position in the mic file (accepted mic bytes / 32) when the recorder
  // accepted the first agent frame of the turn. A turn with no agent audio gives null.
  const agentAtMicRows: ReadonlyArray<{
    readonly name: string;
    readonly drive: (recorder: CallRecorder) => void;
    readonly turn: CallRecordManifest["turns"][number];
  }> = [
    {
      name: "a turn with agent audio",
      drive: (recorder) => {
        for (let seq = 0; seq < 10; seq += 1) {
          recorder.micFrame(seq, frame(640, 1));
        }
        recorder.userSpeechStart(1, 2);
        recorder.userSpeechEnd(1, 6);
        recorder.agentFrame(1, frame(960, 2));
        recorder.agentFrame(1, frame(960, 3));
        for (let seq = 10; seq < 20; seq += 1) {
          recorder.micFrame(seq, frame(640, 4));
        }
        recorder.playback(1, 40, false);
      },
      turn: {
        turn_id: 1,
        mic: { start_ms: 40, end_ms: 140 },
        agent: { start_ms: 0, end_ms: 40 },
        played_ms: 40,
        interrupted: false,
        agent_at_mic_ms: 200,
      },
    },
    {
      name: "a turn with no agent audio",
      drive: (recorder) => {
        for (let seq = 0; seq < 10; seq += 1) {
          recorder.micFrame(seq, frame(640, 1));
        }
        recorder.userSpeechStart(1, 2);
        recorder.userSpeechEnd(1, 6);
      },
      turn: {
        turn_id: 1,
        mic: { start_ms: 40, end_ms: 140 },
        agent: null,
        played_ms: null,
        interrupted: false,
        agent_at_mic_ms: null,
      },
    },
    {
      name: "a turn that stops by barge-in",
      drive: (recorder) => {
        for (let seq = 0; seq < 10; seq += 1) {
          recorder.micFrame(seq, frame(640, 1));
        }
        recorder.userSpeechStart(1, 2);
        recorder.userSpeechEnd(1, 6);
        for (let i = 0; i < 5; i += 1) {
          recorder.agentFrame(1, frame(960, i + 2));
        }
        for (let seq = 10; seq < 15; seq += 1) {
          recorder.micFrame(seq, frame(640, 4));
        }
        recorder.playback(1, 60, true);
      },
      turn: {
        turn_id: 1,
        mic: { start_ms: 40, end_ms: 140 },
        agent: { start_ms: 0, end_ms: 100 },
        played_ms: 60,
        interrupted: true,
        agent_at_mic_ms: 200,
      },
    },
  ];

  // The rows are [name, row], so that %s gives the name with no quotes.
  it.each(agentAtMicRows.map((row) => [row.name, row] as const))(
    "agent_at_mic_ms: %s",
    async (_name, { drive, turn }) => {
      const w = createHoldWriter();
      w.release();
      const log = createLog();
      const recorder = new CallRecorder({ sessionId: SESSION_ID, writer: w.writer, log });

      drive(recorder);
      recorder.end("user_end_call");
      await recorder.closed;

      expect(w.manifests).toHaveLength(1);
      const manifest = w.manifests[0]!;
      expect(manifest.turns).toEqual([turn]);
      // The key is always in the file: a number or null.
      expect(Object.hasOwn(manifest.turns[0]!, "agent_at_mic_ms")).toBe(true);
      expect(manifest.turns[0]!.agent_at_mic_ms === null).toBe(manifest.turns[0]!.agent === null);
      expect(CallRecordManifestSchema.parse(JSON.parse(JSON.stringify(manifest)))).toEqual(
        manifest,
      );
      expect(log.error).not.toHaveBeenCalled();
    },
  );
});
