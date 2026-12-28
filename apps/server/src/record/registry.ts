import type { FastifyBaseLogger } from "fastify";
import { CallRecorder, type RecordWriter } from "./call-recorder.js";
import type { CallRecordConfig } from "./config.js";
import { FileRecordWriter } from "./file-writer.js";

/**
 * The open call recorders of one server (roadmap Phase 2, call inspector).
 *
 * `buildApp` makes one registry when the record is on. Each agent-mode call gets a
 * recorder from `create`. The `onClose` hook of the app calls `closeAll`, so a server
 * shutdown does not leave a WAV file without its real header.
 */

/** The `callRecord` option of `buildApp`. */
export interface CallRecordAppOptions extends CallRecordConfig {
  /** Makes the writer of one call. Default: a `FileRecordWriter` in `dir`. */
  readonly createWriter?: (sessionId: string) => RecordWriter;
  /** The upper bound of the write queue of one call. Default: 4 MiB. */
  readonly maxQueueBytes?: number;
}

export interface CallRecordRegistryOptions {
  readonly dir: string;
  readonly log: Pick<FastifyBaseLogger, "error">;
  readonly createWriter?: (sessionId: string) => RecordWriter;
  readonly maxQueueBytes?: number;
}

export class CallRecordRegistry {
  private readonly dir: string;
  private readonly log: Pick<FastifyBaseLogger, "error">;
  private readonly createWriter: ((sessionId: string) => RecordWriter) | undefined;
  private readonly maxQueueBytes: number | undefined;
  /** The open recorders and their session IDs, in create order. */
  private readonly open = new Map<CallRecorder, string>();

  constructor(options: CallRecordRegistryOptions) {
    this.dir = options.dir;
    this.log = options.log;
    this.createWriter = options.createWriter;
    this.maxQueueBytes = options.maxQueueBytes;
  }

  /** Makes the recorder of one call. It stays in the open set until its files are complete. */
  create(sessionId: string): CallRecorder {
    const writer =
      this.createWriter !== undefined
        ? this.createWriter(sessionId)
        : new FileRecordWriter({ dir: this.dir, sessionId });
    const recorder = new CallRecorder({
      sessionId,
      writer,
      log: this.log,
      ...(this.maxQueueBytes !== undefined ? { maxQueueBytes: this.maxQueueBytes } : {}),
    });
    this.open.set(recorder, sessionId);
    void recorder.closed.then(() => {
      this.open.delete(recorder);
    });
    return recorder;
  }

  /** The count of recorders whose files are not complete yet. */
  get openCount(): number {
    return this.open.size;
  }

  /**
   * A new array of the session IDs of the recorders whose files are not complete yet, in
   * create order. The data retention sweep never deletes the record files of these sessions.
   */
  openSessionIds(): string[] {
    return [...this.open.values()];
  }

  /**
   * Ends each open recorder with `server_shutdown` (a recorder that has ended keeps its
   * end reason) and waits until the files of each are complete. It never rejects.
   */
  async closeAll(): Promise<void> {
    const recorders = [...this.open.keys()];
    for (const recorder of recorders) {
      try {
        recorder.end("server_shutdown");
      } catch (err) {
        this.log.error({ err }, "call_record_end_failed");
      }
    }
    await Promise.allSettled(recorders.map((recorder) => recorder.closed));
    // The `closed` handlers of `create` run before this line, but remove each one here
    // too, so that the open set is empty when this promise resolves.
    for (const recorder of recorders) {
      this.open.delete(recorder);
    }
  }
}
