/**
 * One simulated call of the load test, as a state machine.
 * Pure code: no I/O, no timer and no clock. Each method gets the time as nowMs (milliseconds).
 * The caller does the socket work: it sends each action that a method gives.
 * Each method takes nowMs, also a method that does not read it (void _nowMs), so that the caller code is the same for all events.
 */
import {
  type AudioStartKind,
  type ClientJsonEvent,
  type ServerJsonEvent,
  type TurnMetricsEvent,
  decodeAgentAudioFrame,
} from "@amadeus/protocol";
import { FRAME_MS, firstFrameDueMs } from "./frames.js";
import type { CallWindowData } from "./types.js";

/** The maximum number of mic frames that one poll sends. A late call catches up in steps. */
export const MAX_FRAMES_PER_POLL = 5;
/** The number of mic frame send times that the call keeps (4096 frames = 81.92 s). */
export const SEND_TIME_SLOTS = 4096;
/** PCM16LE mono 24 kHz: 24 samples of 2 bytes in each millisecond. */
export const PCM_24K_BYTES_PER_MS = 48;

export type CallAction =
  | { readonly type: "send_json"; readonly event: ClientJsonEvent }
  | { readonly type: "send_frame"; readonly frame: Uint8Array };

export interface SimulatedCallOptions {
  /** The fixture frames of 640 B. The call sends them in a loop. */
  readonly frames: readonly Uint8Array[];
  /** The index of the first fixture frame that the call sends. */
  readonly fixtureOffset: number;
  /** The start of the 20 ms grid of all calls. */
  readonly epochMs: number;
  /** The phase of the grid of this call. */
  readonly phaseMs: number;
  /** The maximum time from open to session_ready for a ready call. */
  readonly readyTimeoutMs: number;
}

interface TurnAudio {
  kind: AudioStartKind;
  expectedSeq: number;
  bytes: number;
  firstAudioAtMs: number | null;
  firstReplyAtMs: number | null;
}

interface PendingPlayback {
  readonly turnId: number;
  readonly dueMs: number;
  readonly playedMs: number;
}

interface MutableWindowData {
  errorEvents: number;
  audioDefects: number;
  turns: number;
  turnsOk: number;
  responseMs: number[];
  totalMs: number[];
  vadEndMs: number[];
  sendLatenessMs: number[];
}

export class SimulatedCall {
  readonly #options: SimulatedCallOptions;

  #openAtMs: number | null = null;
  #readyAtMs: number | null = null;
  #closed = false;
  #socketError = false;
  #streamStopped = false;

  #seq = 0;
  #nextDueMs = 0;
  readonly #sendTimeMs = new Float64Array(SEND_TIME_SLOTS);
  readonly #sendTimeSeq = new Int32Array(SEND_TIME_SLOTS).fill(-1);

  readonly #turns = new Map<number, TurnAudio>();
  #pendingPlayback: PendingPlayback[] = [];

  #windowOpen = false;
  #windowClosed = false;
  readonly #data: MutableWindowData = {
    errorEvents: 0,
    audioDefects: 0,
    turns: 0,
    turnsOk: 0,
    responseMs: [],
    totalMs: [],
    vadEndMs: [],
    sendLatenessMs: [],
  };
  #frozen: CallWindowData | null = null;

  constructor(options: SimulatedCallOptions) {
    if (options.frames.length === 0) throw new RangeError("SimulatedCall: frames must not be empty");
    this.#options = options;
  }

  get isReady(): boolean {
    return this.#readyAtMs !== null;
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  get framesSent(): number {
    return this.#seq;
  }

  /** The socket opened: send session_start. */
  onOpen(nowMs: number): CallAction[] {
    this.#openAtMs = nowMs;
    return [{ type: "send_json", event: { type: "session_start", timezone: "UTC", protocol_version: 1 } }];
  }

  onJson(event: ServerJsonEvent, nowMs: number): CallAction[] {
    switch (event.type) {
      case "session_ready":
        this.#onSessionReady(nowMs);
        break;
      case "audio_start":
        this.#onAudioStart(event.turn_id, event.kind, event.seq);
        break;
      case "agent_audio_end":
        this.#onAgentAudioEnd(event.turn_id, event.total_bytes, nowMs);
        break;
      case "turn_metrics":
        this.#onTurnMetrics(event);
        break;
      case "error":
        this.#addError();
        break;
      default:
        break;
    }
    return [];
  }

  onBinary(frame: Uint8Array, nowMs: number): CallAction[] {
    let decoded: ReturnType<typeof decodeAgentAudioFrame>;
    try {
      decoded = decodeAgentAudioFrame(frame);
    } catch {
      this.#addDefect();
      return [];
    }
    const { turn_id: turnId, seq } = decoded.header;
    const turn = this.#turns.get(turnId);
    if (turn === undefined) {
      this.#addDefect();
      return [];
    }
    if (seq !== turn.expectedSeq) this.#addDefect();
    turn.expectedSeq = seq + 1;
    turn.bytes += decoded.pcm24k.byteLength;
    if (turn.firstAudioAtMs === null) turn.firstAudioAtMs = nowMs;
    if (turn.kind === "reply" && turn.firstReplyAtMs === null) turn.firstReplyAtMs = nowMs;
    return [];
  }

  /** A message that does not parse as a server event. */
  onBadMessage(_nowMs: number): void {
    void _nowMs;
    this.#addError();
  }

  onSocketError(_nowMs: number): void {
    void _nowMs;
    this.#addError();
    this.#socketError = true;
    this.#streamStopped = true;
  }

  onClose(_nowMs: number): void {
    void _nowMs;
    this.#closed = true;
    this.#streamStopped = true;
  }

  /** Gives the mic frames and the playback_done events that are due at nowMs. */
  poll(nowMs: number): CallAction[] {
    const actions: CallAction[] = [];
    if (this.#streaming()) {
      const { frames, fixtureOffset } = this.#options;
      let sent = 0;
      while (nowMs >= this.#nextDueMs && sent < MAX_FRAMES_PER_POLL) {
        const seq = this.#seq;
        const frame = frames[(fixtureOffset + seq) % frames.length];
        if (frame === undefined) break;
        actions.push({ type: "send_frame", frame });
        const slot = seq % SEND_TIME_SLOTS;
        this.#sendTimeMs[slot] = nowMs;
        this.#sendTimeSeq[slot] = seq;
        if (this.#inWindow()) this.#data.sendLatenessMs.push(nowMs - this.#nextDueMs);
        this.#seq = seq + 1;
        this.#nextDueMs += FRAME_MS;
        sent += 1;
      }
    }
    if (this.#pendingPlayback.length > 0 && this.#socketOpen()) {
      const later: PendingPlayback[] = [];
      for (const playback of this.#pendingPlayback) {
        if (nowMs >= playback.dueMs) {
          actions.push({
            type: "send_json",
            event: { type: "playback_done", turn_id: playback.turnId, played_ms: playback.playedMs },
          });
        } else {
          later.push(playback);
        }
      }
      this.#pendingPlayback = later;
    }
    return actions;
  }

  /** Starts the measurement window: lateness and turns count from now. */
  openWindow(_nowMs: number): void {
    void _nowMs;
    if (this.#windowClosed) return;
    this.#windowOpen = true;
  }

  /** Stops the measurement window. After this, no event changes windowData(). */
  closeWindow(_nowMs: number): void {
    void _nowMs;
    if (this.#windowClosed) return;
    this.#frozen = this.#snapshot();
    this.#windowOpen = false;
    this.#windowClosed = true;
  }

  /** Stops the stream, and gives end_call if the socket is open. */
  endCall(_nowMs: number): CallAction[] {
    void _nowMs;
    this.#streamStopped = true;
    if (!this.#socketOpen()) return [];
    return [{ type: "send_json", event: { type: "end_call" } }];
  }

  windowData(): CallWindowData {
    return this.#frozen ?? this.#snapshot();
  }

  #snapshot(): CallWindowData {
    const ready =
      this.#openAtMs !== null &&
      this.#readyAtMs !== null &&
      this.#readyAtMs - this.#openAtMs <= this.#options.readyTimeoutMs;
    return {
      ready,
      openAtEnd: this.#socketOpen(),
      errorEvents: this.#data.errorEvents,
      audioDefects: this.#data.audioDefects,
      turns: this.#data.turns,
      turnsOk: this.#data.turnsOk,
      responseMs: [...this.#data.responseMs],
      totalMs: [...this.#data.totalMs],
      vadEndMs: [...this.#data.vadEndMs],
      sendLatenessMs: [...this.#data.sendLatenessMs],
    };
  }

  #socketOpen(): boolean {
    return this.#openAtMs !== null && !this.#closed && !this.#socketError;
  }

  #streaming(): boolean {
    return this.#readyAtMs !== null && !this.#streamStopped && this.#socketOpen();
  }

  #inWindow(): boolean {
    return this.#windowOpen && !this.#windowClosed;
  }

  #addError(): void {
    if (!this.#windowClosed) this.#data.errorEvents += 1;
  }

  #addDefect(): void {
    if (!this.#windowClosed) this.#data.audioDefects += 1;
  }

  #onSessionReady(nowMs: number): void {
    if (this.#readyAtMs !== null) return;
    this.#readyAtMs = nowMs;
    this.#nextDueMs = firstFrameDueMs(nowMs, this.#options.epochMs, this.#options.phaseMs);
  }

  #onAudioStart(turnId: number, kind: AudioStartKind, seq: number): void {
    const turn = this.#turns.get(turnId);
    if (turn === undefined) {
      this.#turns.set(turnId, { kind, expectedSeq: seq, bytes: 0, firstAudioAtMs: null, firstReplyAtMs: null });
      return;
    }
    turn.kind = kind;
    turn.expectedSeq = seq;
  }

  #onAgentAudioEnd(turnId: number, totalBytes: number, nowMs: number): void {
    const turn = this.#turns.get(turnId);
    const receivedBytes = turn?.bytes ?? 0;
    if (totalBytes !== receivedBytes) this.#addDefect();
    const playedMs = totalBytes / PCM_24K_BYTES_PER_MS;
    const startMs = turn?.firstAudioAtMs ?? nowMs;
    this.#pendingPlayback.push({ turnId, dueMs: startMs + playedMs, playedMs });
  }

  #onTurnMetrics(event: TurnMetricsEvent): void {
    const turn = this.#turns.get(event.turn_id);
    this.#turns.delete(event.turn_id);
    if (!this.#inWindow()) return;
    this.#data.turns += 1;
    if (event.outcome === "ok") this.#data.turnsOk += 1;
    if (event.total_ms !== null) this.#data.totalMs.push(event.total_ms);
    if (event.vad_end_ms !== null) this.#data.vadEndMs.push(event.vad_end_ms);
    const t0Seq = event.t0_seq;
    const replyAtMs = turn?.firstReplyAtMs ?? null;
    if (t0Seq === null || replyAtMs === null) return;
    const slot = t0Seq % SEND_TIME_SLOTS;
    if (this.#sendTimeSeq[slot] !== t0Seq) return;
    const sentAtMs = this.#sendTimeMs[slot];
    if (sentAtMs === undefined) return;
    this.#data.responseMs.push(replyAtMs - sentAtMs);
  }
}
