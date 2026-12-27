import {
  AGENT_AUDIO_KIND,
  PROTOCOL_VERSION,
  encodeAgentAudioFrame,
  type AudioStartKind,
} from "@amadeus/protocol";
import type { FastifyBaseLogger } from "fastify";
import { OUTPUT_FRAME_BYTES } from "../echo/upsampler.js";
import type { Clock } from "./clock.js";
import type {
  AudioSinkCallbacks,
  AudioSinkPort,
  SessionTransport,
} from "./session-runtime.js";
import type { TimerScheduler } from "./timers.js";

const PACING_TICK_MS = 20;
const PACING_LEAD_BUDGET_MS = 500;
const PCM_24K_BYTES_PER_MS = 48;

type SinkQueueItem =
  | {
      readonly type: "frame";
      readonly turnId: number;
      readonly kind: AudioStartKind;
      readonly payload: Uint8Array;
    }
  | {
      readonly type: "end";
      readonly turnId: number;
    };

export interface PacedAudioSinkOptions {
  readonly clock: Clock;
  readonly scheduler: TimerScheduler;
  readonly transport: SessionTransport;
  readonly logger: FastifyBaseLogger;
  readonly callbacks: AudioSinkCallbacks;
  readonly frameBytes?: number;
}

/**
 * Outbound 24 kHz PCM16LE audio sink implementing G18 playback-end pacing,
 * 960 B framing, odd-byte carry/drop, per-turn seq, and total_bytes tracking.
 */
export class PacedAudioSink implements AudioSinkPort {
  readonly #clock: Clock;
  readonly #scheduler: TimerScheduler;
  readonly #transport: SessionTransport;
  readonly #log: FastifyBaseLogger;
  readonly #callbacks: AudioSinkCallbacks;
  readonly #frameBytes: number;

  readonly #queue: SinkQueueItem[] = [];
  readonly #partialByTurn = new Map<
    number,
    { kind: AudioStartKind; bytes: Uint8Array }
  >();
  readonly #nextSeqByTurn = new Map<number, number>();
  readonly #sentBytesByTurn = new Map<number, number>();
  readonly #startedSegments = new Set<string>();
  readonly #abortedTurns = new Set<number>();

  #playEndAt = 0;
  #cancelPumpTimer: (() => void) | null = null;
  // A callback in sendFrame can call enqueuePcm, endTurn or drainUnpaced,
  // and each of them calls pump. A nested pump would send the next frame
  // before the outer frame gets its seq, so 2 frames would get the same seq.
  // The outer loop sends the new queue items itself.
  #pumping = false;
  #unpacedRequested = false;
  #bufferedAmount = 0;
  #maxBufferedAmount = 0;

  constructor(options: PacedAudioSinkOptions) {
    this.#clock = options.clock;
    this.#scheduler = options.scheduler;
    this.#transport = options.transport;
    this.#log = options.logger;
    this.#callbacks = options.callbacks;
    this.#frameBytes = options.frameBytes ?? OUTPUT_FRAME_BYTES;
  }

  sendAudioStart(turnId: number, kind: AudioStartKind): void {
    // Recorded for ordering symmetry; actual wire audio_start is emitted right
    // before the first binary frame of the segment with the exact seq.
    void turnId;
    void kind;
  }

  enqueuePcm(turnId: number, kind: AudioStartKind, pcm24k: Uint8Array): void {
    if (this.#abortedTurns.has(turnId) || pcm24k.byteLength === 0) {
      return;
    }

    const existing = this.#partialByTurn.get(turnId);
    if (existing && existing.kind !== kind) {
      this.flushSegmentRemainder(turnId, existing.kind, existing.bytes);
      this.#partialByTurn.delete(turnId);
    }

    const prev = this.#partialByTurn.get(turnId)?.bytes;
    let combined: Uint8Array;
    if (prev && prev.byteLength > 0) {
      combined = new Uint8Array(prev.byteLength + pcm24k.byteLength);
      combined.set(prev, 0);
      combined.set(pcm24k, prev.byteLength);
    } else {
      combined = pcm24k;
    }

    let offset = 0;
    while (offset + this.#frameBytes <= combined.byteLength) {
      const payload = combined.slice(offset, offset + this.#frameBytes);
      this.#queue.push({ type: "frame", turnId, kind, payload });
      offset += this.#frameBytes;
    }

    if (offset < combined.byteLength) {
      this.#partialByTurn.set(turnId, {
        kind,
        bytes: combined.slice(offset),
      });
    } else {
      this.#partialByTurn.delete(turnId);
    }

    this.pump(true);
  }

  endTurn(turnId: number): void {
    if (this.#abortedTurns.has(turnId)) {
      return;
    }
    const existing = this.#partialByTurn.get(turnId);
    if (existing) {
      this.flushSegmentRemainder(turnId, existing.kind, existing.bytes);
      this.#partialByTurn.delete(turnId);
    }
    this.#queue.push({ type: "end", turnId });
    this.pump(true);
  }

  abortTurn(turnId: number): void {
    this.#abortedTurns.add(turnId);
    this.#partialByTurn.delete(turnId);
    for (let i = this.#queue.length - 1; i >= 0; i -= 1) {
      if (this.#queue[i]!.turnId === turnId) {
        this.#queue.splice(i, 1);
      }
    }
    if (this.#queue.length === 0) {
      this.#playEndAt = 0;
      this.cancelTimer();
    }
  }

  /**
   * Accept audio again for a turn that abortTurn closed. The reducer can abort
   * a reply turn and start it again with the same id (Row 8, abort and merge).
   * The seq and the sent byte count of the turn continue, and each segment
   * sends a new audio_start before its first frame.
   */
  openTurn(turnId: number): void {
    if (!this.#abortedTurns.delete(turnId)) {
      return;
    }
    const prefix = `${turnId}:`;
    for (const segKey of [...this.#startedSegments]) {
      if (segKey.startsWith(prefix)) {
        this.#startedSegments.delete(segKey);
      }
    }
  }

  drainUnpaced(): void {
    this.cancelTimer();
    for (const [turnId, entry] of this.#partialByTurn) {
      if (!this.#abortedTurns.has(turnId)) {
        this.flushSegmentRemainder(turnId, entry.kind, entry.bytes);
      }
    }
    this.#partialByTurn.clear();
    this.pump(false);
  }

  dropAll(): void {
    this.cancelTimer();
    this.#queue.length = 0;
    this.#partialByTurn.clear();
  }

  hasPending(): boolean {
    return this.#queue.length > 0 || this.#partialByTurn.size > 0;
  }

  getTelemetry(): {
    readonly bufferedAmount: number;
    readonly maxBufferedAmount: number;
  } {
    return {
      bufferedAmount: this.#bufferedAmount,
      maxBufferedAmount: this.#maxBufferedAmount,
    };
  }

  /** Visible for tests. */
  getQueuedCount(): number {
    return this.#queue.length;
  }

  /** Visible for tests. */
  getSentBytes(turnId: number): number {
    return this.#sentBytesByTurn.get(turnId) ?? 0;
  }

  private flushSegmentRemainder(
    turnId: number,
    kind: AudioStartKind,
    bytes: Uint8Array,
  ): void {
    if (bytes.byteLength === 0) {
      return;
    }
    let usableLength = bytes.byteLength;
    if (usableLength % 2 === 1) {
      usableLength -= 1;
      this.#log.warn(
        { turnId, kind, droppedBytes: 1 },
        "dropped_trailing_odd_byte",
      );
    }
    if (usableLength > 0) {
      this.#queue.push({
        type: "frame",
        turnId,
        kind,
        payload: bytes.slice(0, usableLength),
      });
    }
  }

  private pump(paced: boolean): void {
    if (this.#pumping) {
      if (!paced) {
        this.#unpacedRequested = true;
      }
      return;
    }
    this.#pumping = true;
    try {
      this.pumpQueue(paced);
    } finally {
      this.#pumping = false;
      this.#unpacedRequested = false;
    }
  }

  private pumpQueue(paced: boolean): void {
    while (this.#queue.length > 0) {
      const head = this.#queue[0]!;
      if (this.#abortedTurns.has(head.turnId)) {
        this.#queue.shift();
        continue;
      }

      if (head.type === "end") {
        this.#queue.shift();
        const totalBytes = this.#sentBytesByTurn.get(head.turnId) ?? 0;
        this.#transport.sendJson({
          type: "agent_audio_end",
          turn_id: head.turnId,
          total_bytes: totalBytes,
        });
        continue;
      }

      const now = this.#clock.now();
      if (paced && !this.#unpacedRequested) {
        const leadMs = Math.max(this.#playEndAt, now) - now;
        if (leadMs >= PACING_LEAD_BUDGET_MS) {
          this.ensureTimer();
          return;
        }
      }

      this.#queue.shift();
      this.sendFrame(head.turnId, head.kind, head.payload, now);

      if (paced && !this.#unpacedRequested) {
        const frameMs = head.payload.byteLength / PCM_24K_BYTES_PER_MS;
        this.#playEndAt = Math.max(this.#playEndAt, now) + frameMs;
      }
    }

    this.cancelTimer();
  }

  private sendFrame(
    turnId: number,
    kind: AudioStartKind,
    payload: Uint8Array,
    now: number,
  ): void {
    const seq = this.#nextSeqByTurn.get(turnId) ?? 0;
    const segKey = `${turnId}:${kind}`;
    const isFirstOfSegment = !this.#startedSegments.has(segKey);

    if (isFirstOfSegment) {
      this.#startedSegments.add(segKey);
      this.#callbacks.onFirstFrameSent(turnId, kind, now);
      if (this.#abortedTurns.has(turnId)) {
        return;
      }
      this.#transport.sendJson({
        type: "audio_start",
        turn_id: turnId,
        kind,
        seq,
      });
    }

    const encoded = encodeAgentAudioFrame(
      {
        kind: AGENT_AUDIO_KIND,
        version: PROTOCOL_VERSION,
        turn_id: turnId,
        seq,
      },
      payload,
    );
    this.#transport.sendBinary(encoded);
    this.#callbacks.onFrameSent?.(turnId, kind, payload);

    this.#nextSeqByTurn.set(turnId, seq + 1);
    this.#sentBytesByTurn.set(
      turnId,
      (this.#sentBytesByTurn.get(turnId) ?? 0) + payload.byteLength,
    );

    const buffered = this.#transport.getBufferedAmount?.() ?? 0;
    this.#bufferedAmount = buffered;
    if (buffered > this.#maxBufferedAmount) {
      this.#maxBufferedAmount = buffered;
    }
  }

  private ensureTimer(): void {
    if (this.#cancelPumpTimer !== null) {
      return;
    }
    this.#cancelPumpTimer = this.#scheduler.schedule(PACING_TICK_MS, () => {
      this.#cancelPumpTimer = null;
      this.pump(true);
    });
  }

  private cancelTimer(): void {
    if (this.#cancelPumpTimer) {
      this.#cancelPumpTimer();
      this.#cancelPumpTimer = null;
    }
  }
}
