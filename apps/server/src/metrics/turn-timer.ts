import type { TurnMetricsEvent, TurnOutcome } from "@amadeus/protocol";

interface TurnTimingEntry {
  t0Seq: number | null;
  t0Server: number | null;
  tVadEnd: number | null;
  vadEndMs: number | null;
  tSttFinal: number | null;
  sttFinalMs: number | null;
  tLlmFirstContentOrTool: number | null;
  tLlmFirstContent: number | null;
  llmFirstTokenMs: number | null;
  firstSentenceMs: number | null;
  tToolComplete: number | null;
  /**
   * Copy of the tToolComplete mark that tool_ms used (start of the tool bar).
   * It is not a new stage: later tool calls can write tToolComplete again.
   */
  tToolStart: number | null;
  toolMs: number | null;
  ackAudioMs: number | null;
  tFirstFlushSent: number | null;
  ttsFirstAudioMs: number | null;
  totalMs: number | null;
  detectToStopMs: number | null;
  llmProvider: string | null;
  /** End mark of tool_ms: first content or tool call of the follow-up LLM request. */
  tFollowUpFirst: number | null;
  /** End mark of first_sentence_ms: first sentence sent to TTS. */
  tFirstSentence: number | null;
  /** End mark of ack_audio_ms: first ack frame written to WS. */
  tFirstAckSent: number | null;
  /** End mark of tts_first_audio_ms and total_ms: first reply frame written to WS. */
  tFirstReplySent: number | null;
  /** End mark of the newest turn detector score call with a result (monotonic ms). */
  tTurnDetector: number | null;
  /** Duration of the newest turn detector score call with a result, in ms. */
  turnDetectorMs: number | null;
  /** Result of the newest turn detector score call: 0 to 1, or null for no score. */
  turnDetectorScore: number | null;
  /** The number of turn detector score calls with a result in the turn. */
  turnDetectorCalls: number;
}

/**
 * Read-only copy of the monotonic marks and stage values of one turn (P2 traces).
 */
export type TurnMarks = Readonly<TurnTimingEntry>;

const MAX_RECV_TIMESTAMPS = 1024;
const WS_RTT_WINDOW_SIZE = 5;

function createEmptyEntry(): TurnTimingEntry {
  return {
    t0Seq: null,
    t0Server: null,
    tVadEnd: null,
    vadEndMs: null,
    tSttFinal: null,
    sttFinalMs: null,
    tLlmFirstContentOrTool: null,
    tLlmFirstContent: null,
    llmFirstTokenMs: null,
    firstSentenceMs: null,
    tToolComplete: null,
    tToolStart: null,
    toolMs: null,
    ackAudioMs: null,
    tFirstFlushSent: null,
    ttsFirstAudioMs: null,
    totalMs: null,
    detectToStopMs: null,
    llmProvider: null,
    tFollowUpFirst: null,
    tFirstSentence: null,
    tFirstAckSent: null,
    tFirstReplySent: null,
    tTurnDetector: null,
    turnDetectorMs: null,
    turnDetectorScore: null,
    turnDetectorCalls: 0,
  };
}

/**
 * Computes the median of a non-empty numeric list without mutating it.
 */
function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Returns the offset of a monotonic mark from t0_server, or null if one of the 2 marks is absent.
 */
function offsetFromT0(mark: number | null, t0Server: number | null): number | null {
  if (mark === null || t0Server === null) {
    return null;
  }
  return Math.max(0, mark - t0Server);
}

/**
 * Tracks monotonic per-turn stage timestamps and WS RTTs per DESIGN.md §5.2 & H7/H8.
 */
export class TurnTimer {
  readonly #micRecvAt = new Map<number, number>();
  readonly #turns = new Map<number, TurnTimingEntry>();
  readonly #wsRtts: number[] = [];

  recordMicFrame(seq: number, at: number): void {
    this.#micRecvAt.set(seq, at);
    if (this.#micRecvAt.size > MAX_RECV_TIMESTAMPS) {
      const oldestKey = this.#micRecvAt.keys().next().value;
      if (oldestKey !== undefined) {
        this.#micRecvAt.delete(oldestKey);
      }
    }
  }

  recordWsRtt(rttMs: number): void {
    if (!Number.isFinite(rttMs) || rttMs < 0) {
      return;
    }
    this.#wsRtts.push(rttMs);
    if (this.#wsRtts.length > WS_RTT_WINDOW_SIZE) {
      this.#wsRtts.shift();
    }
  }

  getWsRttMs(fallbackCapMs: number): number {
    if (this.#wsRtts.length === 0) {
      return fallbackCapMs;
    }
    return median(this.#wsRtts);
  }

  get wsRttSamples(): readonly number[] {
    return this.#wsRtts;
  }

  private getOrCreate(turnId: number): TurnTimingEntry {
    let entry = this.#turns.get(turnId);
    if (!entry) {
      entry = createEmptyEntry();
      this.#turns.set(turnId, entry);
    }
    return entry;
  }

  recordVadEnd(
    turnId: number,
    t0Seq: number,
    at: number,
    fallbackVadEndMs: number,
  ): void {
    const entry = this.getOrCreate(turnId);
    const t0Server = this.#micRecvAt.get(t0Seq) ?? null;
    entry.t0Seq = t0Seq;
    entry.t0Server = t0Server;
    entry.tVadEnd = at;
    entry.vadEndMs =
      t0Server !== null ? Math.max(0, at - t0Server) : fallbackVadEndMs;
  }

  recordSttFinal(turnId: number, at: number): void {
    const entry = this.getOrCreate(turnId);
    entry.tSttFinal = at;
    if (entry.tVadEnd !== null) {
      entry.sttFinalMs = Math.max(0, at - entry.tVadEnd);
    }
  }

  recordLlmProvider(turnId: number, providerLabel: string): void {
    const entry = this.getOrCreate(turnId);
    entry.llmProvider = providerLabel;
  }

  recordLlmFirstToken(
    turnId: number,
    at: number,
    isFollowUp: boolean,
    providerLabel?: string,
  ): void {
    const entry = this.getOrCreate(turnId);
    if (isFollowUp) {
      if (entry.tToolComplete !== null && entry.toolMs === null) {
        entry.toolMs = Math.max(0, at - entry.tToolComplete);
        entry.tToolStart = entry.tToolComplete;
        entry.tFollowUpFirst = at;
      }
    } else if (entry.tLlmFirstContentOrTool === null) {
      entry.tLlmFirstContentOrTool = at;
      if (entry.tSttFinal !== null) {
        entry.llmFirstTokenMs = Math.max(0, at - entry.tSttFinal);
      }
      if (providerLabel !== undefined) {
        entry.llmProvider = providerLabel;
      }
    }
    if (entry.tLlmFirstContent === null) {
      entry.tLlmFirstContent = at;
    }
  }

  recordLlmToolCall(
    turnId: number,
    at: number,
    isFollowUp: boolean,
    providerLabel?: string,
  ): void {
    const entry = this.getOrCreate(turnId);
    if (isFollowUp) {
      if (entry.tToolComplete !== null && entry.toolMs === null) {
        entry.toolMs = Math.max(0, at - entry.tToolComplete);
        entry.tToolStart = entry.tToolComplete;
        entry.tFollowUpFirst = at;
      }
    } else if (entry.tLlmFirstContentOrTool === null) {
      entry.tLlmFirstContentOrTool = at;
      if (entry.tSttFinal !== null) {
        entry.llmFirstTokenMs = Math.max(0, at - entry.tSttFinal);
      }
      if (providerLabel !== undefined) {
        entry.llmProvider = providerLabel;
      }
    }
  }

  recordToolComplete(turnId: number, at: number): void {
    const entry = this.getOrCreate(turnId);
    entry.tToolComplete = at;
  }

  recordFirstSentenceToTts(turnId: number, at: number): void {
    const entry = this.getOrCreate(turnId);
    if (entry.firstSentenceMs === null && entry.tLlmFirstContent !== null) {
      entry.firstSentenceMs = Math.max(0, at - entry.tLlmFirstContent);
      entry.tFirstSentence = at;
    }
  }

  recordFirstFlushSent(turnId: number, at: number): void {
    const entry = this.getOrCreate(turnId);
    if (entry.tFirstFlushSent === null) {
      entry.tFirstFlushSent = at;
    }
  }

  /**
   * Records ack_audio_ms when the first ack frame is written to WS ([DECIDED G16h]).
   */
  recordFirstAckSent(turnId: number, at: number): void {
    const entry = this.getOrCreate(turnId);
    if (entry.ackAudioMs === null && entry.t0Server !== null) {
      entry.ackAudioMs = Math.max(0, at - entry.t0Server);
      entry.tFirstAckSent = at;
    }
  }

  /**
   * Records t1_server, tts_first_audio_ms, and total_ms when the first reply frame
   * is written to WS (DESIGN §5.1, H7).
   */
  recordFirstReplySent(turnId: number, at: number): void {
    const entry = this.getOrCreate(turnId);
    if (entry.totalMs !== null) {
      return;
    }
    entry.tFirstReplySent = at;
    if (entry.tFirstFlushSent !== null) {
      entry.ttsFirstAudioMs = Math.max(0, at - entry.tFirstFlushSent);
    }
    if (entry.t0Server !== null) {
      entry.totalMs = Math.max(0, at - entry.t0Server);
    }
  }

  /**
   * Records the result of one turn detector score call (the turn detector stage).
   * The marks keep the newest call and count the calls. buildMetrics does not use them.
   */
  recordTurnDetectorScore(
    turnId: number,
    at: number,
    durationMs: number,
    score: number | null,
  ): void {
    const entry = this.getOrCreate(turnId);
    entry.tTurnDetector = at;
    entry.turnDetectorMs = durationMs;
    entry.turnDetectorScore = score;
    entry.turnDetectorCalls += 1;
  }

  recordInterrupt(turnId: number, detectToStopMs: number): void {
    const entry = this.getOrCreate(turnId);
    entry.detectToStopMs = detectToStopMs;
  }

  buildMetrics(
    turnId: number,
    outcome: TurnOutcome,
    interrupted: boolean,
    opts?: { readonly nullT0Seq?: boolean },
  ): Omit<TurnMetricsEvent, "type"> {
    const entry = this.#turns.get(turnId) ?? createEmptyEntry();
    const nullT0 = opts?.nullT0Seq === true;
    return {
      turn_id: turnId,
      t0_seq: nullT0 ? null : entry.t0Seq,
      vad_end_ms: nullT0 ? null : entry.vadEndMs,
      stt_final_ms: entry.sttFinalMs,
      llm_first_token_ms: entry.llmFirstTokenMs,
      first_sentence_ms: entry.firstSentenceMs,
      tool_ms: entry.toolMs,
      first_sentence_start_ms: offsetFromT0(entry.tLlmFirstContent, entry.t0Server),
      tool_start_ms: offsetFromT0(
        entry.tToolStart ?? entry.tToolComplete,
        entry.t0Server,
      ),
      ack_audio_ms: entry.ackAudioMs,
      tts_first_audio_ms: entry.ttsFirstAudioMs,
      total_ms: entry.totalMs,
      total_client_ms: null,
      client_latency_source: null,
      detect_to_stop_ms: interrupted ? entry.detectToStopMs : null,
      llm_provider: entry.llmProvider,
      outcome,
      interrupted,
    };
  }

  /**
   * Returns a copy of the marks of one turn, or undefined if the turn has no entry.
   */
  getMarks(turnId: number): TurnMarks | undefined {
    const entry = this.#turns.get(turnId);
    return entry ? { ...entry } : undefined;
  }

  deleteTurn(turnId: number): void {
    this.#turns.delete(turnId);
  }
}
