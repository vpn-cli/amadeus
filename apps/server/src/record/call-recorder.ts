import type { CallRecordManifest, EndReason } from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";

/**
 * Optional local audio record of one call (roadmap Phase 2, call inspector).
 *
 * The recorder is a tap of the call, not a pipeline stage. Its port methods are
 * synchronous and do no I/O, so the frame path never waits for the disk. A single
 * async loop gives the queued audio to an injected `RecordWriter`, one chunk at a time.
 * The queue has an upper bound: at the bound, the record of the call stops and the call
 * continues. The recorder belongs to the call, not to a turn, so it takes no AbortSignal:
 * an abort of a turn must not remove audio that the server sent.
 */

/** PCM16LE mono 16 kHz: 2 bytes x 16 samples in each ms. */
export const MIC_BYTES_PER_MS = 32;
/** PCM16LE mono 24 kHz: 2 bytes x 24 samples in each ms. */
export const AGENT_BYTES_PER_MS = 48;
/** The default upper bound of the write queue of one call. */
export const DEFAULT_MAX_QUEUE_BYTES = 4 * 1024 * 1024;

/** The duration of one client mic frame (640 B, seq step 1). */
const MIC_FRAME_MS = 20;
const MIC_SAMPLE_RATE = 16000;
const AGENT_SAMPLE_RATE = 24000;

export type RecordStream = "mic" | "agent";
export type CallRecordEndReason = EndReason | "server_shutdown";
export type CallRecordStopReason = "queue_overflow" | "write_error";

// The JSON file of the record: the shared type of CallRecordManifestSchema (docs/call-record.md).
export type { CallRecordManifest };

/** One entry of `turns` in the JSON file of the record. */
export type CallRecordTurn = CallRecordManifest["turns"][number];
export type CallRecordRange = NonNullable<CallRecordTurn["mic"]>;
export type CallRecordStreamInfo = CallRecordManifest["mic"];

export function callRecordFileNames(sessionId: string): {
  readonly mic: string;
  readonly agent: string;
  readonly manifest: string;
} {
  return {
    mic: `${sessionId}.mic.wav`,
    agent: `${sessionId}.agent.wav`,
    manifest: `${sessionId}.json`,
  };
}

/** Writes the record of one call. The recorder calls it from one async loop only. */
export interface RecordWriter {
  append(stream: RecordStream, pcm: Uint8Array): Promise<void>;
  finalize(manifest: CallRecordManifest): Promise<void>;
}

/** The synchronous tap that the runtime calls. Each method returns at once and never throws. */
export interface CallRecordPort {
  micFrame(seq: number, pcm16k: Uint8Array): void;
  agentFrame(turnId: number, pcm24k: Uint8Array): void;
  userSpeechStart(turnId: number, startSeq: number): void;
  userSpeechEnd(turnId: number, t0Seq: number): void;
  playback(turnId: number, playedMs: number, interrupted: boolean): void;
  end(reason: CallRecordEndReason | null): void;
}

export interface CallRecorderOptions {
  readonly sessionId: string;
  readonly writer: RecordWriter;
  readonly log: Pick<FastifyBaseLogger, "error">;
  readonly maxQueueBytes?: number;
}

interface QueuedChunk {
  readonly stream: RecordStream;
  readonly bytes: Uint8Array;
}

interface TurnState {
  /** The smallest startSeq of the turn, or null if the turn has no userSpeechStart. */
  micStartSeq: number | null;
  /** The largest t0Seq of the turn, or null if the turn has no userSpeechEnd. */
  micEndSeq: number | null;
  /** Accepted agent bytes before the first frame of the turn (B0). */
  agentStartBytes: number | null;
  /** Accepted agent bytes through the last frame of the turn (B1). */
  agentEndBytes: number | null;
  /** Accepted mic bytes when the recorder accepted the first agent frame of the turn. */
  agentAtMicBytes: number | null;
  playedMs: number | null;
  interrupted: boolean;
  hasPlayback: boolean;
}

function clamp(value: number, max: number): number {
  return Math.min(Math.max(value, 0), max);
}

export class CallRecorder implements CallRecordPort {
  readonly closed: Promise<void>;

  private readonly sessionId: string;
  private readonly writer: RecordWriter;
  private readonly log: Pick<FastifyBaseLogger, "error">;
  private readonly maxQueueBytes: number;

  /** FIFO queue: the chunks from index `head` are not written yet. */
  private queue: Array<QueuedChunk | undefined> = [];
  private head = 0;
  private queued = 0;

  private stop: CallRecordStopReason | null = null;
  private ended = false;
  private endReason: CallRecordEndReason | null = null;
  private running = false;
  private finalizeStarted = false;
  private resolveClosed!: () => void;

  private micWrittenBytes = 0;
  private agentWrittenBytes = 0;
  private agentAcceptedBytes = 0;
  /** The mic bytes that the recorder accepted: the position in the mic file. */
  private micAcceptedBytes = 0;
  private readonly turns = new Map<number, TurnState>();

  constructor(options: CallRecorderOptions) {
    this.sessionId = options.sessionId;
    this.writer = options.writer;
    this.log = options.log;
    this.maxQueueBytes = options.maxQueueBytes ?? DEFAULT_MAX_QUEUE_BYTES;
    this.closed = new Promise<void>((resolve) => {
      this.resolveClosed = resolve;
    });
  }

  /** The bytes that are in the queue and whose `append` did not resolve yet. */
  get queuedBytes(): number {
    return this.queued;
  }

  get stopReason(): CallRecordStopReason | null {
    return this.stop;
  }

  micFrame(seq: number, pcm16k: Uint8Array): void {
    if (this.enqueue("mic", pcm16k)) {
      this.micAcceptedBytes += pcm16k.byteLength;
    }
  }

  agentFrame(turnId: number, pcm24k: Uint8Array): void {
    const start = this.agentAcceptedBytes;
    if (!this.enqueue("agent", pcm24k)) {
      return;
    }
    this.agentAcceptedBytes += pcm24k.byteLength;
    const turn = this.turn(turnId);
    if (turn.agentStartBytes === null) {
      turn.agentStartBytes = start;
      turn.agentAtMicBytes = this.micAcceptedBytes;
    }
    turn.agentEndBytes = this.agentAcceptedBytes;
  }

  userSpeechStart(turnId: number, startSeq: number): void {
    if (!this.active()) {
      return;
    }
    const turn = this.turn(turnId);
    turn.micStartSeq =
      turn.micStartSeq === null ? startSeq : Math.min(turn.micStartSeq, startSeq);
  }

  userSpeechEnd(turnId: number, t0Seq: number): void {
    if (!this.active()) {
      return;
    }
    const turn = this.turns.get(turnId);
    if (turn === undefined || turn.micStartSeq === null) {
      return;
    }
    turn.micEndSeq = turn.micEndSeq === null ? t0Seq : Math.max(turn.micEndSeq, t0Seq);
  }

  playback(turnId: number, playedMs: number, interrupted: boolean): void {
    if (!this.active()) {
      return;
    }
    const turn = this.turns.get(turnId);
    if (turn === undefined || turn.agentStartBytes === null || turn.hasPlayback) {
      return;
    }
    turn.hasPlayback = true;
    turn.playedMs = playedMs;
    turn.interrupted = interrupted;
  }

  end(reason: CallRecordEndReason | null): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.endReason = reason;
    // If the loop runs, it calls finalize when the queue is empty.
    this.kick();
  }

  private active(): boolean {
    return !this.ended && this.stop === null;
  }

  private turn(turnId: number): TurnState {
    let turn = this.turns.get(turnId);
    if (turn === undefined) {
      turn = {
        micStartSeq: null,
        micEndSeq: null,
        agentStartBytes: null,
        agentEndBytes: null,
        agentAtMicBytes: null,
        playedMs: null,
        interrupted: false,
        hasPlayback: false,
      };
      this.turns.set(turnId, turn);
    }
    return turn;
  }

  /** Adds a copy of the bytes to the queue. Returns true if the recorder accepted the chunk. */
  private enqueue(stream: RecordStream, pcm: Uint8Array): boolean {
    if (!this.active() || pcm.byteLength === 0) {
      return false;
    }
    if (this.queued + pcm.byteLength > this.maxQueueBytes) {
      this.stop = "queue_overflow";
      this.log.error(
        {
          sessionId: this.sessionId,
          maxQueueBytes: this.maxQueueBytes,
          queuedBytes: this.queued,
        },
        "call_record_queue_overflow",
      );
      return false;
    }
    // `new Uint8Array(view)` copies the bytes (Buffer#slice would give a view).
    this.queue.push({ stream, bytes: new Uint8Array(pcm) });
    this.queued += pcm.byteLength;
    this.kick();
    return true;
  }

  /** Starts the write loop if it does not run. The loop starts after the current call returns. */
  private kick(): void {
    if (this.running || this.finalizeStarted) {
      return;
    }
    this.running = true;
    void this.run().catch(() => {
      // Last guard: `closed` never rejects and never stays pending after end.
      this.running = false;
      this.resolveClosed();
    });
  }

  private async run(): Promise<void> {
    // Leave the frame call before the first writer call.
    await Promise.resolve();
    for (;;) {
      const chunk = this.queue[this.head];
      if (chunk === undefined) {
        break;
      }
      try {
        await this.writer.append(chunk.stream, chunk.bytes);
      } catch (err) {
        this.failWrite(err);
        break;
      }
      this.queue[this.head] = undefined;
      this.head += 1;
      this.queued -= chunk.bytes.byteLength;
      if (chunk.stream === "mic") {
        this.micWrittenBytes += chunk.bytes.byteLength;
      } else {
        this.agentWrittenBytes += chunk.bytes.byteLength;
      }
      this.compact();
    }
    this.running = false;
    if (this.ended && !this.finalizeStarted) {
      this.finalizeStarted = true;
      await this.finish();
    }
  }

  private compact(): void {
    if (this.head === this.queue.length) {
      this.queue = [];
      this.head = 0;
    } else if (this.head >= 1024 && this.head * 2 >= this.queue.length) {
      this.queue = this.queue.slice(this.head);
      this.head = 0;
    }
  }

  private failWrite(err: unknown): void {
    this.queue = [];
    this.head = 0;
    this.queued = 0;
    if (this.stop === null) {
      this.stop = "write_error";
      this.log.error({ sessionId: this.sessionId, err }, "call_record_write_failed");
    }
  }

  private async finish(): Promise<void> {
    try {
      await this.writer.finalize(this.manifest());
    } catch (err) {
      this.log.error({ sessionId: this.sessionId, err }, "call_record_finalize_failed");
    }
    this.resolveClosed();
  }

  private manifest(): CallRecordManifest {
    const names = callRecordFileNames(this.sessionId);
    const micDurationMs = this.micWrittenBytes / MIC_BYTES_PER_MS;
    const agentDurationMs = this.agentWrittenBytes / AGENT_BYTES_PER_MS;
    const turns: CallRecordTurn[] = [...this.turns.entries()]
      .sort(([a], [b]) => a - b)
      .map(([turnId, turn]) => ({
        turn_id: turnId,
        mic:
          turn.micStartSeq === null
            ? null
            : {
                start_ms: clamp(turn.micStartSeq * MIC_FRAME_MS, micDurationMs),
                end_ms:
                  turn.micEndSeq === null
                    ? micDurationMs
                    : clamp((turn.micEndSeq + 1) * MIC_FRAME_MS, micDurationMs),
              },
        agent:
          turn.agentStartBytes === null || turn.agentEndBytes === null
            ? null
            : {
                start_ms: clamp(turn.agentStartBytes / AGENT_BYTES_PER_MS, agentDurationMs),
                end_ms: clamp(turn.agentEndBytes / AGENT_BYTES_PER_MS, agentDurationMs),
              },
        played_ms: turn.playedMs,
        interrupted: turn.interrupted,
        // The position in the mic file when the server sent the first agent audio of the turn.
        agent_at_mic_ms:
          turn.agentAtMicBytes === null
            ? null
            : clamp(turn.agentAtMicBytes / MIC_BYTES_PER_MS, micDurationMs),
      }));
    return {
      version: 1,
      session_id: this.sessionId,
      status: this.stop === null ? "complete" : "truncated",
      stop_reason: this.stop,
      end_reason: this.endReason,
      mic: {
        file: names.mic,
        sample_rate: MIC_SAMPLE_RATE,
        channels: 1,
        bytes: this.micWrittenBytes,
        duration_ms: micDurationMs,
      },
      agent: {
        file: names.agent,
        sample_rate: AGENT_SAMPLE_RATE,
        channels: 1,
        bytes: this.agentWrittenBytes,
        duration_ms: agentDurationMs,
      },
      turns,
    };
  }
}
