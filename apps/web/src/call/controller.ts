import {
  CreateSessionResponseSchema,
  GetSessionResponseSchema,
  PROTOCOL_VERSION,
  ServerJsonEventSchema,
  pcm16LeToFloat32,
  type AudioStartKind,
  type EndReason,
  type GetSessionResponse,
  type SessionMode,
  type SessionState,
  type ToolStatusEvent,
  type TurnMetricsEvent,
  type TurnOutcome,
} from "@amadeus/protocol";
import {
  assertValidMicFrameBytes,
  decodeServerAudioFrame,
} from "../audio/audio-codec.js";
import type { CaptureWorkletOutboundMessage } from "../audio/capture.worklet.js";
import {
  BoxDecimator,
  ECHO_SAMPLE_RATE,
  SampleHistory,
} from "../audio/echo-reference.js";
import { createLevelTap, type LevelTap } from "../audio/level-tap.js";
import { readOutputDeviceType, type OutputDeviceType } from "../audio/output-device.js";
import captureWorkletUrl from "../audio/capture.worklet.js?worker&url";
import {
  PLAYBACK_SAMPLE_RATE,
  PlaybackStreamGate,
} from "../audio/jitter-buffer.js";
import {
  createMicVadDetector,
  type ClientVadDetector,
  type CreateMicVadDetectorOptions,
} from "../audio/vad-detector.js";
import type { PlaybackWorkletOutboundMessage } from "../audio/playback.worklet.js";
import playbackWorkletUrl from "../audio/playback.worklet.js?worker&url";
import type { CallCostBody } from "../components/call-cost.js";
import { loadCallCost } from "../inspector/load.js";
import {
  INITIAL_BARGE_IN_STATE,
  decideBargeIn,
  resolveBargeInConfig,
  type BargeInConfig,
  type BargeInEvent,
  type BargeInState,
} from "./barge-in.js";
import {
  ECHO_DELAY_TOLERANCE_MS,
  ECHO_FOLLOW_STEP_MS,
  ECHO_MAX_DELAY_MS,
  ECHO_REFERENCE_SAMPLES,
  ECHO_WINDOW_SAMPLES,
  EchoFollower,
  classifySound,
  detectEcho,
  hasPlayedSound,
  matchAtDelay,
} from "./echo-guard.js";
import { EchoFinder } from "./echo-finder.js";
import { EchoMask } from "./echo-mask.js";
import { clearEchoDelay, readEchoDelay, saveEchoDelay } from "./echo-memory.js";
import { connectionFailedView, describeRefusal, type RefusalView } from "./refusal.js";
import {
  SUMMARY_REFETCH_DELAY_MS,
  createSessionDataFetcher,
  type SessionDataFetcher,
} from "./session-data.js";

export { SUMMARY_REFETCH_DELAY_MS } from "./session-data.js";

export type ConnectionStatus =
  | "idle"
  | "requesting_mic"
  | "connecting"
  | "connected"
  | "disconnected";

export interface UserPartialCaption {
  readonly kind: "user_partial";
  readonly id: string;
  readonly turnId: number;
  readonly text: string;
}

export interface UserFinalCaption {
  readonly kind: "user_final";
  readonly id: string;
  readonly turnId: number;
  readonly text: string;
}

export interface AgentSentencePart {
  readonly idx: number;
  readonly text: string;
}

export interface AgentCaption {
  readonly kind: "agent";
  readonly id: string;
  readonly turnId: number;
  readonly sentences: readonly AgentSentencePart[];
  readonly text: string;
  readonly interrupted: boolean;
}

export type CaptionItem = UserPartialCaption | UserFinalCaption | AgentCaption;

export interface ActiveToolStatus {
  readonly turnId: number;
  readonly name: string;
  readonly phase: ToolStatusEvent["phase"];
}

export type ClientLatencySource = "outputLatency" | "baseLatency" | "none";

export interface TurnLatencyEntry {
  readonly turnId: number;
  readonly t0Seq: number | null;
  readonly totalServerMs: number | null;
  readonly totalClientMs: number | null;
  readonly clientLatencySource: ClientLatencySource | null;
  readonly outcome: TurnOutcome;
}

export type TranscriptLoadStatus = "idle" | "loading" | "loaded" | "error";

/**
 * The cost of the saved call (GET /sessions/:id/cost). 'idle' = no result yet, also while a request
 * is open. 'none' = no cost to show: a 404 or a request that failed.
 */
export type CallCostState =
  | { readonly kind: "idle" }
  | { readonly kind: "ready"; readonly cost: CallCostBody }
  | { readonly kind: "none" };

export interface CallTelemetry {
  readonly captureSampleRate: number | null;
  readonly inputChannels: number | null;
  readonly framesSent: number;
  readonly captureSeqGaps: number;
  readonly preReadyDropped: number;
  readonly startDelayMs: number | null;
  readonly driftFrames: number | null;
  readonly minDriftFrames: number | null;
  readonly maxDriftFrames: number | null;
  readonly playbackFramesReceived: number;
  readonly playbackSeqGaps: number;
  readonly playbackDuplicates: number;
  readonly playbackTurnId: number | null;
  readonly playbackBufferedMs: number;
  readonly playbackPlayedMs: number;
  readonly playbackUnderruns: number;
  readonly playbackOverflows: number;
  readonly playbackWindowRmsDb: number | null;
  readonly playbackMaxWindowRmsDb: number | null;
  readonly wsBufferedAmount: number;
  readonly maxWsBufferedAmount: number;
  readonly clientVadTriggersDuringPlayback: number;
  readonly clientVadMisfiresDuringPlayback: number;
  readonly bargeInCount: number;
  readonly lastDetectToStopMs: number | null;
  /** The speech starts during the playback that were an echo of the agent (no interrupt). */
  readonly echoOnsetCount: number;
  /** The delay of the last echo, from the playback worklet to the microphone. */
  readonly lastEchoDelayMs: number | null;
  /** The type of the default audio output at the start of the call. It never holds the device name. */
  readonly outputDeviceType: OutputDeviceType | null;
}

export interface VoiceCallSnapshot {
  readonly mode: SessionMode;
  readonly echoMode: boolean;
  readonly connectionStatus: ConnectionStatus;
  readonly serverState: SessionState;
  readonly sessionId: string | null;
  readonly endReason: EndReason | null;
  readonly errorMessage: string | null;
  readonly errorRecoverable: boolean;
  /** Why the last start of a call failed, in plain words, or null. */
  readonly refusal: RefusalView | null;
  readonly outputMuted: boolean;
  readonly captions: readonly CaptionItem[];
  readonly activeTool: ActiveToolStatus | null;
  readonly turnLatencies: readonly TurnLatencyEntry[];
  /** Each turn_metrics event of the call, as the server sent it (one per turn_id). */
  readonly turnMetrics: readonly TurnMetricsEvent[];
  readonly transcriptStatus: TranscriptLoadStatus;
  readonly transcriptData: GetSessionResponse | null;
  readonly transcriptError: string | null;
  readonly callCost: CallCostState;
  readonly telemetry: CallTelemetry;
}

export interface VoiceCallControllerOptions {
  readonly mode?: SessionMode;
  readonly echoMode?: boolean;
  readonly createVadDetector?: (
    options: CreateMicVadDetectorOptions,
  ) => Promise<ClientVadDetector>;
  /**
   * The barge-in option. If it is absent, the controller reads the page URL
   * (`?bargein=two-stage&bargein_commit_ms=<ms>`, see ./barge-in.ts). The default is one-stage.
   */
  readonly bargeIn?: BargeInConfig;
}

const FRAME_MS = 20;
const MIC_SAMPLE_RATE = 16000;
const ECHO_FOLLOW_FRAMES = ECHO_FOLLOW_STEP_MS / FRAME_MS;
/** After this time of agent audio with no echo, the delay of an earlier call is no longer true. */
const ECHO_HINT_TRIAL_MS = 5000;
const DRIFT_INTERVAL_MS = 1000;
const END_CALL_CLOSE_TIMEOUT_MS = 300;
/** A refusal body that stalls must not keep the microphone open. */
const REFUSAL_BODY_TIMEOUT_MS = 2000;
const MAX_SENT_TIMESTAMPS = 2048;
const BARGE_IN_GAIN_RAMP_SEC = 0.005;
const INTERRUPT_PLAYED_SAMPLES_WAIT_MS = 20;

export const INITIAL_TELEMETRY: CallTelemetry = {
  captureSampleRate: null,
  inputChannels: null,
  framesSent: 0,
  captureSeqGaps: 0,
  preReadyDropped: 0,
  startDelayMs: null,
  driftFrames: null,
  minDriftFrames: null,
  maxDriftFrames: null,
  playbackFramesReceived: 0,
  playbackSeqGaps: 0,
  playbackDuplicates: 0,
  playbackTurnId: null,
  playbackBufferedMs: 0,
  playbackPlayedMs: 0,
  playbackUnderruns: 0,
  playbackOverflows: 0,
  playbackWindowRmsDb: null,
  playbackMaxWindowRmsDb: null,
  wsBufferedAmount: 0,
  maxWsBufferedAmount: 0,
  clientVadTriggersDuringPlayback: 0,
  clientVadMisfiresDuringPlayback: 0,
  bargeInCount: 0,
  lastDetectToStopMs: null,
  echoOnsetCount: 0,
  lastEchoDelayMs: null,
  outputDeviceType: null,
};

export function resolveInitialMode(
  search = typeof window !== "undefined" ? window.location.search : "",
): SessionMode {
  try {
    const mode = new URLSearchParams(search).get("mode");
    if (mode === "echo") {
      return "echo";
    }
  } catch {
    // Fall back to agent mode below.
  }
  return "agent";
}

export function computeDriftFrames(
  highestWorkletSeq: number,
  firstWorkletFrameAt: number,
  now: number,
): number {
  const elapsedMs = Math.max(0, now - firstWorkletFrameAt);
  const expectedFrames = Math.floor(elapsedMs / FRAME_MS) + 1;
  return highestWorkletSeq + 1 - expectedFrames;
}

export function resolveClientTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && tz.length > 0) {
      Intl.DateTimeFormat(undefined, { timeZone: tz });
      return tz;
    }
  } catch {
    // Fall back to UTC below.
  }
  return "UTC";
}

function readAudioContextLatency(ctx: AudioContext | null): {
  readonly latencyMs: number;
  readonly source: ClientLatencySource;
} {
  if (!ctx) {
    return { latencyMs: 0, source: "none" };
  }
  const outputLatency = (ctx as { outputLatency?: unknown }).outputLatency;
  if (
    typeof outputLatency === "number" &&
    Number.isFinite(outputLatency) &&
    outputLatency > 0
  ) {
    return { latencyMs: outputLatency * 1000, source: "outputLatency" };
  }
  const baseLatency = (ctx as { baseLatency?: unknown }).baseLatency;
  if (
    typeof baseLatency === "number" &&
    Number.isFinite(baseLatency) &&
    baseLatency > 0
  ) {
    return { latencyMs: baseLatency * 1000, source: "baseLatency" };
  }
  return { latencyMs: 0, source: "none" };
}

/** A start that POST /sessions refused, with the text for the visitor. */
class CallRefusedError extends Error {
  readonly view: RefusalView;

  constructor(view: RefusalView) {
    super(view.sentence);
    this.name = "CallRefusedError";
    this.view = view;
  }
}

/** The JSON body of a refusal, or null if it is not JSON or does not end in time. */
async function readRefusalBody(res: Response): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), REFUSAL_BODY_TIMEOUT_MS);
  });
  try {
    return await Promise.race([res.json().catch(() => null) as Promise<unknown>, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** Sends POST /sessions. Throws CallRefusedError if there is no answer or the status is not ok. */
async function postSession(mode: SessionMode): Promise<Response> {
  let res: Response | null = null;
  try {
    res = await fetch("/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode }),
    });
  } catch {
    // No answer: the view of a network failure below.
  }
  if (res?.ok) {
    return res;
  }
  const nowMs = Date.now();
  const body: unknown = res === null ? null : await readRefusalBody(res);
  throw new CallRefusedError(
    describeRefusal({
      status: res?.status ?? null,
      body,
      retryAfter: res?.headers.get("retry-after") ?? null,
      nowMs,
      timeZone: resolveClientTimezone(),
    }),
  );
}

/** The URL of GET /sessions/:id, with the session token in the query when the server gave one. */
function sessionUrl(sessionId: string, token: string | null): string {
  const tokenQuery = token === null ? "" : `?token=${encodeURIComponent(token)}`;
  return `/sessions/${encodeURIComponent(sessionId)}${tokenQuery}`;
}

function formatMicPermissionError(err: unknown): string {
  if (err instanceof DOMException) {
    if (err.name === "NotAllowedError" || err.name === "PermissionDeniedError") {
      return "Microphone permission was denied. Allow microphone access and try again.";
    }
    if (err.name === "NotFoundError" || err.name === "DevicesNotFoundError") {
      return "No microphone was found on this device.";
    }
    return `Microphone access failed (${err.name}): ${err.message}`;
  }
  if (err instanceof Error) {
    return `Microphone access failed: ${err.message}`;
  }
  return "Microphone access failed.";
}

function applyTranscriptPartial(
  captions: readonly CaptionItem[],
  turnId: number,
  text: string,
): readonly CaptionItem[] {
  const nextWithoutPartial = captions.filter((c) => c.kind !== "user_partial");
  if (text.length === 0) {
    return nextWithoutPartial;
  }
  return [
    ...nextWithoutPartial,
    { kind: "user_partial", id: "partial", turnId, text },
  ];
}

function applyTranscriptFinal(
  captions: readonly CaptionItem[],
  turnId: number,
  text: string,
): readonly CaptionItem[] {
  const finalItem: UserFinalCaption = {
    kind: "user_final",
    id: `user-${turnId}`,
    turnId,
    text,
  };
  const existingFinalIdx = captions.findIndex(
    (c) => c.kind === "user_final" && c.turnId === turnId,
  );
  if (existingFinalIdx >= 0) {
    return captions
      .map((c, idx) => (idx === existingFinalIdx ? finalItem : c))
      .filter((c) => c.kind !== "user_partial");
  }

  const partialIdx = captions.findIndex((c) => c.kind === "user_partial");
  if (partialIdx >= 0) {
    return captions.map((c, idx) => (idx === partialIdx ? finalItem : c));
  }
  return [...captions, finalItem];
}

function applyAgentText(
  captions: readonly CaptionItem[],
  turnId: number,
  sentenceIdx: number,
  text: string,
): readonly CaptionItem[] {
  const existingIdx = captions.findIndex(
    (c) => c.kind === "agent" && c.turnId === turnId,
  );

  const upsertSentences = (
    prev: readonly AgentSentencePart[],
  ): readonly AgentSentencePart[] => {
    const filtered = prev.filter((s) => s.idx !== sentenceIdx);
    const next = [...filtered, { idx: sentenceIdx, text }];
    next.sort((a, b) => a.idx - b.idx);
    return next;
  };

  const joinSentences = (parts: readonly AgentSentencePart[]): string =>
    parts
      .map((s) => s.text.trim())
      .filter((s) => s.length > 0)
      .join(" ");

  if (existingIdx >= 0) {
    const existing = captions[existingIdx] as AgentCaption;
    const sentences = upsertSentences(existing.sentences);
    const updated: AgentCaption = {
      ...existing,
      sentences,
      text: joinSentences(sentences),
    };
    return captions.map((c, idx) => (idx === existingIdx ? updated : c));
  }

  const sentences = upsertSentences([]);
  const created: AgentCaption = {
    kind: "agent",
    id: `agent-${turnId}`,
    turnId,
    sentences,
    text: joinSentences(sentences),
    interrupted: false,
  };

  const partialIdx = captions.findIndex((c) => c.kind === "user_partial");
  if (partialIdx >= 0) {
    return [
      ...captions.slice(0, partialIdx),
      created,
      ...captions.slice(partialIdx),
    ];
  }
  return [...captions, created];
}

function markAgentCaptionInterrupted(
  captions: readonly CaptionItem[],
  turnId: number,
): readonly CaptionItem[] {
  let changed = false;
  const next = captions.map((item) => {
    if (item.kind === "agent" && item.turnId === turnId && !item.interrupted) {
      changed = true;
      return { ...item, interrupted: true };
    }
    return item;
  });
  return changed ? next : captions;
}

interface T1ClientRecord {
  readonly t1Client: number;
  readonly source: ClientLatencySource;
}

interface PendingInterrupt {
  readonly detectToStopMs: number;
  readonly fallbackTimerId: ReturnType<typeof setTimeout>;
}

/** The pause of a two-stage barge-in (one turn at a time). */
interface BargeInPause {
  readonly turnId: number;
  /** The state of decideBargeIn (phase "paused"). */
  state: BargeInState;
  /** The time from the detection to the post of "pause" (the definition of detect_to_stop_ms). */
  readonly detectToStopMs: number;
  /** performance.now() directly after the post of "pause". */
  readonly pausedAtMs: number;
  /** playedSamples of the worklet "paused" reply (null until the reply arrives). */
  pausedPlayedSamples: number | null;
  readonly commitTimerId: ReturnType<typeof setTimeout>;
}

/** The speech that started as an echo. It is examined until its end (see EchoFollower). */
interface EchoSpeech {
  readonly follower: EchoFollower;
  framesSinceTest: number;
}

/** A mic frame of 640 B with the time at which it came from the capture worklet. */
interface CapturedFrame {
  readonly bytes: Uint8Array;
  readonly capturedAt: number;
}

interface MutableRuntime {
  ws: WebSocket | null;
  captureCtx: AudioContext | null;
  playbackCtx: AudioContext | null;
  mediaStream: MediaStream | null;
  sourceNode: MediaStreamAudioSourceNode | null;
  captureNode: AudioWorkletNode | null;
  captureSilentGain: GainNode | null;
  playbackNode: AudioWorkletNode | null;
  playbackGain: GainNode | null;
  micTap: LevelTap | null;
  agentTap: LevelTap | null;
  vadDetector: ClientVadDetector | null;
  driftIntervalId: ReturnType<typeof setInterval> | null;
  closeTimeoutId: ReturnType<typeof setTimeout> | null;
  streamGate: PlaybackStreamGate;
  sentAtMs: Map<number, number>;
  replyAnchorSeqByTurn: Map<number, number>;
  audioKindByTurn: Map<number, AudioStartKind>;
  t1ClientByTurn: Map<number, T1ClientRecord>;
  requiredPlaybackSamplesByTurn: Map<number, number>;
  playedSamplesByTurn: Map<number, number>;
  playbackDoneSentTurns: Set<number>;
  interruptedSentTurns: Set<number>;
  pendingInterrupts: Map<number, PendingInterrupt>;
  bargeInPause: BargeInPause | null;
  playbackGainMutedForBargeIn: boolean;
  readonly micEchoDecimator: BoxDecimator;
  readonly micHistory: SampleHistory;
  readonly playedHistory: SampleHistory;
  echoSpeech: EchoSpeech | null;
  /** Finds the delay of the first echo of the call, until the echo mask knows it. */
  echoFinder: EchoFinder;
  /** The time of a speech start that can be an echo or the caller, while the finder examines it. */
  openSpeechStartAt: number | null;
  readonly echoMask: EchoMask<CapturedFrame>;
  /** The delay that this call stored for the next call, or null. */
  storedEchoDelayMs: number | null;
  sessionReady: boolean;
  userEnded: boolean;
  startClickPerfMs: number | null;
  firstWorkletFrameAt: number | null;
  highestWorkletSeq: number;
  expectedWorkletSeq: number;
  framesSent: number;
  captureSeqGaps: number;
  preReadyDropped: number;
  startDelayMs: number | null;
  driftFrames: number | null;
  minDriftFrames: number | null;
  maxDriftFrames: number | null;
  captureSampleRate: number | null;
  inputChannels: number | null;
  playbackTurnId: number | null;
  playbackBufferedMs: number;
  playbackPlayedMs: number;
  playbackUnderruns: number;
  playbackOverflows: number;
  playbackWindowRmsDb: number | null;
  playbackMaxWindowRmsDb: number | null;
  wsBufferedAmount: number;
  maxWsBufferedAmount: number;
  clientVadTriggersDuringPlayback: number;
  clientVadMisfiresDuringPlayback: number;
  bargeInCount: number;
  lastDetectToStopMs: number | null;
  echoOnsetCount: number;
  lastEchoDelayMs: number | null;
  outputDeviceType: OutputDeviceType | null;
}

function createInitialRuntime(): MutableRuntime {
  return {
    ws: null,
    captureCtx: null,
    playbackCtx: null,
    mediaStream: null,
    sourceNode: null,
    captureNode: null,
    captureSilentGain: null,
    playbackNode: null,
    playbackGain: null,
    micTap: null,
    agentTap: null,
    vadDetector: null,
    driftIntervalId: null,
    closeTimeoutId: null,
    streamGate: new PlaybackStreamGate(),
    sentAtMs: new Map(),
    replyAnchorSeqByTurn: new Map(),
    audioKindByTurn: new Map(),
    t1ClientByTurn: new Map(),
    requiredPlaybackSamplesByTurn: new Map(),
    playedSamplesByTurn: new Map(),
    playbackDoneSentTurns: new Set(),
    interruptedSentTurns: new Set(),
    pendingInterrupts: new Map(),
    bargeInPause: null,
    playbackGainMutedForBargeIn: false,
    micEchoDecimator: new BoxDecimator(MIC_SAMPLE_RATE / ECHO_SAMPLE_RATE),
    micHistory: new SampleHistory(ECHO_WINDOW_SAMPLES),
    playedHistory: new SampleHistory(ECHO_REFERENCE_SAMPLES),
    echoSpeech: null,
    echoFinder: new EchoFinder(),
    openSpeechStartAt: null,
    echoMask: new EchoMask(),
    storedEchoDelayMs: null,
    sessionReady: false,
    userEnded: false,
    startClickPerfMs: null,
    firstWorkletFrameAt: null,
    highestWorkletSeq: -1,
    expectedWorkletSeq: 0,
    framesSent: 0,
    captureSeqGaps: 0,
    preReadyDropped: 0,
    startDelayMs: null,
    driftFrames: null,
    minDriftFrames: null,
    maxDriftFrames: null,
    captureSampleRate: null,
    inputChannels: null,
    playbackTurnId: null,
    playbackBufferedMs: 0,
    playbackPlayedMs: 0,
    playbackUnderruns: 0,
    playbackOverflows: 0,
    playbackWindowRmsDb: null,
    playbackMaxWindowRmsDb: null,
    wsBufferedAmount: 0,
    maxWsBufferedAmount: 0,
    clientVadTriggersDuringPlayback: 0,
    clientVadMisfiresDuringPlayback: 0,
    bargeInCount: 0,
    lastDetectToStopMs: null,
    echoOnsetCount: 0,
    lastEchoDelayMs: null,
    outputDeviceType: null,
  };
}

/**
 * Framework-agnostic voice call controller managing mic capture, WebSocket
 * signaling/audio, AudioWorklet playback, live captions, latency, and transcripts.
 */
export class VoiceCallController {
  #runtime: MutableRuntime = createInitialRuntime();
  #mounted = true;
  /**
   * The session token of POST /sessions for snapshot.sessionId (null = the server sent none).
   * It stays in this field only: not in the snapshot, storage, a cookie, a log or the page URL.
   */
  #sessionToken: string | null = null;
  /** The timer of the automatic second GET for a null summary (null = no timer is pending). */
  #summaryRefetchTimer: ReturnType<typeof setTimeout> | null = null;
  /** True when the current call started its one timer for a null summary. startCall() resets it. */
  #summaryRefetchUsed = false;
  /** The open cost request (null = no request is open). */
  #costRequest: AbortController | null = null;
  #snapshot: VoiceCallSnapshot;
  readonly #listeners = new Set<() => void>();
  readonly #createVadDetector: (
    options: CreateMicVadDetectorOptions,
  ) => Promise<ClientVadDetector>;
  readonly #bargeIn: BargeInConfig;

  constructor(options: VoiceCallControllerOptions = {}) {
    this.#createVadDetector = options.createVadDetector ?? createMicVadDetector;
    this.#bargeIn =
      options.bargeIn ??
      resolveBargeInConfig(
        typeof window !== "undefined" ? window.location.search : "",
      );
    const mode: SessionMode =
      options.mode ??
      (options.echoMode !== undefined
        ? options.echoMode
          ? "echo"
          : "agent"
        : resolveInitialMode());
    const echoMode = mode === "echo";
    this.#snapshot = {
      mode,
      echoMode,
      connectionStatus: "idle",
      serverState: "IDLE",
      sessionId: null,
      endReason: null,
      errorMessage: null,
      errorRecoverable: false,
      refusal: null,
      outputMuted: echoMode,
      captions: [],
      activeTool: null,
      turnLatencies: [],
      turnMetrics: [],
      transcriptStatus: "idle",
      transcriptData: null,
      transcriptError: null,
      callCost: { kind: "idle" },
      telemetry: INITIAL_TELEMETRY,
    };
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): VoiceCallSnapshot => {
    return this.#snapshot;
  };

  /** Current RMS of the mic and agent level taps, for the orb. 0 when no call runs. */
  readonly readLevels = (): { mic: number; agent: number } => {
    const rt = this.#runtime;
    return {
      mic: rt.micTap?.readRms() ?? 0,
      agent: rt.agentTap?.readRms() ?? 0,
    };
  };

  mount(): void {
    this.#mounted = true;
    globalThis.navigator?.mediaDevices?.addEventListener?.("devicechange", clearEchoDelay);
  }

  unmount(): void {
    this.#mounted = false;
    globalThis.navigator?.mediaDevices?.removeEventListener?.("devicechange", clearEchoDelay);
    this.#clearSummaryRefetch();
    this.#abortCostRequest();
    this.#runtime.userEnded = true;
    this.#closeSocketNow(1000, "unmount");
    void this.#cleanupMediaAndAudio();
  }

  readonly setMode = (nextMode: SessionMode): void => {
    const status = this.#snapshot.connectionStatus;
    if (
      status === "requesting_mic" ||
      status === "connecting" ||
      status === "connected"
    ) {
      return;
    }
    const echoMode = nextMode === "echo";
    this.#setSnapshot(
      {
        mode: nextMode,
        echoMode,
        outputMuted: echoMode,
      },
      true,
    );
  };

  readonly dismissError = (): void => {
    if (this.#snapshot.errorRecoverable) {
      this.#setSnapshot({ errorMessage: null, errorRecoverable: false }, true);
    }
  };

  readonly toggleMute = (): void => {
    const next = !this.#snapshot.outputMuted;
    const gainNode = this.#runtime.playbackGain;
    if (gainNode) {
      gainNode.gain.value = next ? 0 : 1;
    }
    this.#setSnapshot({ outputMuted: next }, true);
  };

  /**
   * Gives a fetcher for the data routes of the current session (the call inspector), or
   * null if no call has a session ID. The fetcher holds the session ID and the private
   * session token of this time in a closure, so the token is not in the snapshot. This
   * method changes no state.
   */
  readonly getSessionDataFetcher = (): SessionDataFetcher | null => {
    const sessionId = this.#snapshot.sessionId;
    if (sessionId === null) {
      return null;
    }
    return createSessionDataFetcher(sessionId, this.#sessionToken);
  };

  readonly loadTranscript = async (): Promise<void> => {
    const sessionId = this.#snapshot.sessionId;
    if (!sessionId) {
      return;
    }
    const token = this.#sessionToken;
    this.#setSnapshot({
      transcriptStatus: "loading",
      transcriptError: null,
    });
    try {
      const res = await fetch(sessionUrl(sessionId, token));
      if (!res.ok) {
        this.#setSnapshot({
          transcriptStatus: "error",
          transcriptError: `Failed to load transcript (HTTP ${res.status}).`,
        });
        return;
      }
      const raw: unknown = await res.json();
      const parsed = GetSessionResponseSchema.safeParse(raw);
      if (!parsed.success) {
        this.#setSnapshot({
          transcriptStatus: "error",
          transcriptError: "Invalid session transcript response.",
        });
        return;
      }
      this.#setSnapshot({
        transcriptStatus: "loaded",
        transcriptData: parsed.data,
        transcriptError: null,
      });
      if (parsed.data.summary === null) {
        this.#scheduleSummaryRefetch(sessionId, token);
      }
      // No await: the load of the transcript does not wait for the cost.
      void this.#requestCallCost(sessionId, token);
    } catch (err) {
      this.#setSnapshot({
        transcriptStatus: "error",
        transcriptError:
          err instanceof Error
            ? `Failed to load transcript: ${err.message}`
            : "Failed to load transcript.",
      });
    }
  };

  readonly endCall = (): void => {
    const rt = this.#runtime;
    const ws = rt.ws;
    if (rt.sessionReady && ws?.readyState === WebSocket.OPEN) {
      for (const last of rt.echoMask.drain()) {
        this.#sendMicFrame(ws, last.frame, last.masked);
      }
    }
    rt.userEnded = true;
    rt.sessionReady = false;

    let patch: Partial<VoiceCallSnapshot> | undefined;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: "end_call" }));
      } catch {
        // Fall through to socket close.
      }
      if (rt.closeTimeoutId === null) {
        rt.closeTimeoutId = setTimeout(() => {
          this.#closeSocketNow(1000, "user_end_call");
        }, END_CALL_CLOSE_TIMEOUT_MS);
      }
    } else {
      this.#closeSocketNow(1000, "user_end_call");
      patch = {
        connectionStatus: "disconnected",
        serverState: "ENDED",
      };
    }

    void this.#cleanupMediaAndAudio();
    this.#syncTelemetry(patch);
  };

  readonly startCall = async (): Promise<void> => {
    const prevRt = this.#runtime;
    if (prevRt.ws && prevRt.ws.readyState !== WebSocket.CLOSED) {
      return;
    }

    // F6: Create both AudioContexts synchronously inside the click handler before the first await.
    let captureCtx: AudioContext;
    let playbackCtx: AudioContext;
    try {
      captureCtx = new AudioContext();
      playbackCtx = new AudioContext({ sampleRate: PLAYBACK_SAMPLE_RATE });
    } catch (err) {
      this.#setSnapshot({
        errorMessage:
          err instanceof Error
            ? `AudioContext initialization failed: ${err.message}`
            : "AudioContext initialization failed.",
        errorRecoverable: false,
        // The view of an earlier refusal would hide this error.
        refusal: null,
      });
      return;
    }

    const rt = createInitialRuntime();
    rt.captureCtx = captureCtx;
    rt.playbackCtx = playbackCtx;
    rt.startClickPerfMs = performance.now();
    rt.captureSampleRate = captureCtx.sampleRate;
    this.#runtime = rt;

    const callMode = this.#snapshot.mode;

    this.#sessionToken = null;
    this.#clearSummaryRefetch();
    this.#summaryRefetchUsed = false;
    this.#abortCostRequest();
    this.#syncTelemetry({
      errorMessage: null,
      errorRecoverable: false,
      refusal: null,
      endReason: null,
      sessionId: null,
      captions: [],
      activeTool: null,
      turnLatencies: [],
      turnMetrics: [],
      transcriptStatus: "idle",
      transcriptData: null,
      transcriptError: null,
      callCost: { kind: "idle" },
      serverState: "IDLE",
      connectionStatus: "requesting_mic",
    });

    // Ask for mic permission before calling POST /sessions (spec section 6 row 1).
    let stream: MediaStream;
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("navigator.mediaDevices.getUserMedia is unavailable");
      }
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
    } catch (err) {
      await this.#cleanupMediaAndAudio();
      if (this.#mounted) {
        this.#setSnapshot({
          connectionStatus: "idle",
          errorMessage: formatMicPermissionError(err),
          errorRecoverable: false,
        });
      }
      return;
    }
    rt.mediaStream = stream;
    // The microphone permission also gives the names of the outputs, so this asks for nothing.
    void readOutputDeviceType(navigator.mediaDevices).then((type) => {
      rt.outputDeviceType = type;
    });
    navigator.mediaDevices.addEventListener?.("devicechange", this.#onDeviceChange);
    // The caller can change the output while the browser asks for the microphone, so read it now.
    rt.echoFinder = new EchoFinder(readEchoDelay(Date.now()));

    // F6: Call resume() after getUserMedia; fail cleanly if a context stays suspended.
    try {
      await Promise.all([captureCtx.resume(), playbackCtx.resume()]);
      if (
        captureCtx.state === "suspended" ||
        playbackCtx.state === "suspended"
      ) {
        throw new Error("AudioContext stayed suspended after resume()");
      }
    } catch (err) {
      await this.#cleanupMediaAndAudio();
      if (this.#mounted) {
        this.#setSnapshot({
          connectionStatus: "idle",
          errorMessage:
            err instanceof Error
              ? err.message
              : "AudioContext failed to resume.",
          errorRecoverable: false,
        });
      }
      return;
    }

    if (!this.#mounted) {
      await this.#cleanupMediaAndAudio();
      return;
    }

    this.#setSnapshot({ connectionStatus: "connecting" });

    try {
      // Load worklets and create session.
      await Promise.all([
        captureCtx.audioWorklet.addModule(captureWorkletUrl),
        playbackCtx.audioWorklet.addModule(playbackWorkletUrl),
      ]);

      const sessionRes = await postSession(callMode);
      const sessionJson: unknown = await sessionRes.json();
      const created = CreateSessionResponseSchema.safeParse(sessionJson);
      if (!created.success) {
        throw new Error("POST /sessions returned an invalid session_id");
      }
      const createdSessionId = created.data.session_id;
      const createdToken = created.data.token ?? null;
      if (this.#mounted) {
        this.#sessionToken = createdToken;
        this.#setSnapshot({ sessionId: createdSessionId });
      }

      const source = captureCtx.createMediaStreamSource(stream);
      const captureNode = new AudioWorkletNode(captureCtx, "capture-processor", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        processorOptions: {
          sampleRate: captureCtx.sampleRate,
        },
      });
      const captureSilentGain = captureCtx.createGain();
      captureSilentGain.gain.value = 0;

      const playbackNode = new AudioWorkletNode(
        playbackCtx,
        "playback-processor",
        {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [1],
        },
      );
      const playbackGain = playbackCtx.createGain();
      playbackGain.gain.value = this.#snapshot.outputMuted ? 0 : 1;

      rt.sourceNode = source;
      rt.captureNode = captureNode;
      rt.captureSilentGain = captureSilentGain;
      rt.playbackNode = playbackNode;
      rt.playbackGain = playbackGain;

      playbackNode.port.onmessage = (
        event: MessageEvent<PlaybackWorkletOutboundMessage>,
      ) => {
        const msg = event.data;
        if (!msg) {
          return;
        }
        if (msg.type === "played_audio") {
          rt.playedHistory.push(msg.samples);
          return;
        }
        if (msg.type === "interrupted") {
          rt.playedSamplesByTurn.set(msg.turnId, msg.playedSamples);
          const pending = rt.pendingInterrupts.get(msg.turnId);
          if (pending) {
            this.#sendInterruptMessage(
              msg.turnId,
              msg.playedSamples,
              pending.detectToStopMs,
            );
          }
          return;
        }
        if (msg.type === "paused") {
          const pause = rt.bargeInPause;
          if (pause !== null && pause.turnId === msg.turnId) {
            pause.pausedPlayedSamples = msg.playedSamples;
            rt.playedSamplesByTurn.set(msg.turnId, msg.playedSamples);
          }
          return;
        }
        if (msg.type === "pause_overflow") {
          // The kept audio does not fit in the ring: commit the interrupt before the limit.
          const pause = rt.bargeInPause;
          if (pause !== null && pause.turnId === msg.turnId) {
            this.#commitPausedBargeIn();
          }
          return;
        }
        if (msg.type !== "stats") {
          return;
        }
        rt.playbackTurnId = msg.turnId;
        rt.playbackBufferedMs = msg.bufferedSamples / 24;
        rt.playbackPlayedMs = msg.playedSamples / 24;
        rt.playbackUnderruns = msg.underruns;
        rt.playbackOverflows = msg.overflows;
        rt.playbackWindowRmsDb = msg.windowRmsDb;
        rt.playbackMaxWindowRmsDb = msg.maxWindowRmsDb;
        if (msg.turnId !== null) {
          rt.playedSamplesByTurn.set(msg.turnId, msg.playedSamples);
          this.#maybeSendPlaybackDone(msg.turnId);
        }
        this.#syncTelemetry();
      };

      playbackNode.connect(playbackGain);
      playbackGain.connect(playbackCtx.destination);
      // Level tap for the orb: a parallel branch with no output connection.
      rt.agentTap = createLevelTap(playbackCtx, playbackNode);

      if (callMode === "agent") {
        const vadDetector = await this.#createVadDetector({
          stream,
          audioContext: captureCtx,
          onSpeechStart: () => {
            this.#handleVadSpeechStart();
          },
          onSpeechRealStart: () => {
            this.#handleVadSpeechRealStart();
          },
          onVADMisfire: () => {
            this.#handleVadMisfire();
          },
          onSpeechEnd: () => {
            this.#handleVadSpeechEnd();
          },
        });
        if (!this.#mounted || rt.userEnded) {
          await vadDetector.destroy();
          await this.#cleanupMediaAndAudio();
          return;
        }
        rt.vadDetector = vadDetector;
        await vadDetector.start();
      }

      const wsScheme = window.location.protocol === "https:" ? "wss:" : "ws:";
      const wsTokenQuery =
        createdToken === null ? "" : `&token=${encodeURIComponent(createdToken)}`;
      const wsUrl = `${wsScheme}//${window.location.host}/ws/voice?session_id=${encodeURIComponent(createdSessionId)}${wsTokenQuery}`;
      const ws = new WebSocket(wsUrl);
      // F7: Force ArrayBuffer binary frames.
      ws.binaryType = "arraybuffer";
      rt.ws = ws;
      // The last error event before session_ready: the reason of the server for a failed start.
      let startErrorCode: string | null = null;

      captureNode.port.onmessage = (
        event: MessageEvent<CaptureWorkletOutboundMessage>,
      ) => {
        const msg = event.data;
        if (!msg) {
          return;
        }
        if (msg.type === "meta") {
          rt.captureSampleRate = msg.sampleRate;
          rt.inputChannels = msg.channelCount;
          this.#syncTelemetry();
          return;
        }

        if (msg.type === "frame") {
          const now = performance.now();
          if (msg.seq > rt.expectedWorkletSeq) {
            rt.captureSeqGaps += msg.seq - rt.expectedWorkletSeq;
          }
          rt.expectedWorkletSeq = msg.seq + 1;
          if (msg.seq > rt.highestWorkletSeq) {
            rt.highestWorkletSeq = msg.seq;
          }

          if (rt.firstWorkletFrameAt === null) {
            rt.firstWorkletFrameAt = now;
            if (rt.startClickPerfMs !== null) {
              rt.startDelayMs = now - rt.startClickPerfMs;
            }
            const drift = computeDriftFrames(
              rt.highestWorkletSeq,
              rt.firstWorkletFrameAt,
              now,
            );
            rt.driftFrames = drift;
            rt.minDriftFrames = drift;
            rt.maxDriftFrames = drift;
            this.#syncTelemetry();
          }

          rt.micHistory.push(
            rt.micEchoDecimator.process(pcm16LeToFloat32(msg.pcm16Le)),
          );
          this.#followEchoSpeech();
          this.#findEcho();

          // F5: Drop frames before session_ready and count them.
          if (!rt.sessionReady || ws.readyState !== WebSocket.OPEN) {
            rt.preReadyDropped += 1;
            return;
          }

          const captured = { bytes: assertValidMicFrameBytes(msg.pcm16Le), capturedAt: now };
          for (const next of rt.echoMask.push(captured, rt.micHistory, rt.playedHistory)) {
            this.#sendMicFrame(ws, next.frame, next.masked);
          }
          this.#storeEchoDelay();
        }
      };

      source.connect(captureNode);
      captureNode.connect(captureSilentGain);
      captureSilentGain.connect(captureCtx.destination);
      // Level tap for the orb: a parallel branch with no output connection.
      rt.micTap = createLevelTap(captureCtx, source);

      rt.driftIntervalId = setInterval(() => {
        const current = this.#runtime;
        if (
          current.firstWorkletFrameAt !== null &&
          current.highestWorkletSeq >= 0
        ) {
          const drift = computeDriftFrames(
            current.highestWorkletSeq,
            current.firstWorkletFrameAt,
            performance.now(),
          );
          current.driftFrames = drift;
          if (
            current.minDriftFrames === null ||
            drift < current.minDriftFrames
          ) {
            current.minDriftFrames = drift;
          }
          if (
            current.maxDriftFrames === null ||
            drift > current.maxDriftFrames
          ) {
            current.maxDriftFrames = drift;
          }
        }
        if (current.ws) {
          current.wsBufferedAmount = current.ws.bufferedAmount;
          if (current.ws.bufferedAmount > current.maxWsBufferedAmount) {
            current.maxWsBufferedAmount = current.ws.bufferedAmount;
          }
        }
        this.#syncTelemetry();
      }, DRIFT_INTERVAL_MS);

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: "session_start",
            timezone: resolveClientTimezone(),
            protocol_version: PROTOCOL_VERSION,
          }),
        );
      };

      ws.onmessage = (event: MessageEvent<unknown>) => {
        const data = event.data;
        if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
          const frameInput =
            data instanceof ArrayBuffer
              ? data
              : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          try {
            const { header, samples } = decodeServerAudioFrame(frameInput);
            const outcome = rt.streamGate.onAudioFrame(
              header.turn_id,
              header.seq,
              samples,
            );
            if (outcome.action === "play") {
              this.#dropPauseForOtherTurn(outcome.turnId);
              this.#restorePlaybackGainIfNeeded();
              if (outcome.flushed) {
                playbackNode.port.postMessage({
                  type: "flush",
                  turnId: outcome.turnId,
                });
              }
              const replyAnchorSeq = rt.replyAnchorSeqByTurn.get(header.turn_id);
              if (
                replyAnchorSeq !== undefined &&
                header.seq >= replyAnchorSeq &&
                !rt.t1ClientByTurn.has(header.turn_id)
              ) {
                const { latencyMs, source: latencySource } =
                  readAudioContextLatency(rt.playbackCtx);
                rt.t1ClientByTurn.set(header.turn_id, {
                  t1Client: performance.now() + latencyMs,
                  source: latencySource,
                });
              }
              playbackNode.port.postMessage(
                {
                  type: "push",
                  turnId: outcome.turnId,
                  samples: outcome.samples,
                },
                [outcome.samples.buffer],
              );
            }
          } catch (err) {
            if (this.#mounted) {
              this.#setSnapshot({
                errorMessage:
                  err instanceof Error
                    ? `Audio decode error: ${err.message}`
                    : "Audio decode error.",
                errorRecoverable: false,
              });
            }
          }
          return;
        }

        if (typeof data !== "string") {
          return;
        }

        let rawJson: unknown;
        try {
          rawJson = JSON.parse(data);
        } catch {
          return;
        }

        const parsed = ServerJsonEventSchema.safeParse(rawJson);
        if (!parsed.success) {
          return;
        }

        const msg = parsed.data;
        switch (msg.type) {
          case "session_ready": {
            rt.sessionReady = true;
            this.#syncTelemetry(
              this.#mounted ? { connectionStatus: "connected" } : undefined,
            );
            return;
          }
          case "state": {
            if (this.#mounted) {
              this.#setSnapshot({ serverState: msg.state });
            }
            return;
          }
          case "transcript_partial": {
            if (this.#mounted) {
              this.#setSnapshot({
                captions: applyTranscriptPartial(
                  this.#snapshot.captions,
                  msg.turn_id,
                  msg.text,
                ),
              });
            }
            return;
          }
          case "transcript_final": {
            if (this.#mounted) {
              this.#setSnapshot({
                captions: applyTranscriptFinal(
                  this.#snapshot.captions,
                  msg.turn_id,
                  msg.text,
                ),
              });
            }
            return;
          }
          case "agent_text": {
            if (this.#mounted) {
              this.#setSnapshot({
                captions: applyAgentText(
                  this.#snapshot.captions,
                  msg.turn_id,
                  msg.sentence_idx,
                  msg.text,
                ),
              });
            }
            return;
          }
          case "tool_status": {
            if (this.#mounted) {
              this.#setSnapshot({
                activeTool:
                  msg.phase === "started"
                    ? { turnId: msg.turn_id, name: msg.name, phase: msg.phase }
                    : null,
              });
            }
            return;
          }
          case "audio_start": {
            rt.audioKindByTurn.set(msg.turn_id, msg.kind);
            if (msg.kind === "reply" && !rt.replyAnchorSeqByTurn.has(msg.turn_id)) {
              rt.replyAnchorSeqByTurn.set(msg.turn_id, msg.seq);
            }
            const outcome = rt.streamGate.onAudioStart(msg.turn_id, msg.seq);
            if (outcome.action !== "drop_stale") {
              this.#dropPauseForOtherTurn(outcome.turnId);
              this.#restorePlaybackGainIfNeeded();
            }
            if (outcome.action === "flush") {
              playbackNode.port.postMessage({
                type: "flush",
                turnId: outcome.turnId,
              });
            }
            return;
          }
          case "agent_audio_end": {
            if (rt.interruptedSentTurns.has(msg.turn_id)) {
              return;
            }
            rt.requiredPlaybackSamplesByTurn.set(
              msg.turn_id,
              Math.floor(msg.total_bytes / 2),
            );
            playbackNode.port.postMessage({
              type: "drain",
              turnId: msg.turn_id,
            });
            this.#maybeSendPlaybackDone(msg.turn_id);
            return;
          }
          case "turn_metrics": {
            const t0Client =
              msg.t0_seq !== null ? rt.sentAtMs.get(msg.t0_seq) : undefined;
            const t1Info = rt.t1ClientByTurn.get(msg.turn_id);
            const totalClientMs =
              t0Client !== undefined && t1Info !== undefined
                ? Math.max(0, t1Info.t1Client - t0Client)
                : null;
            const clientLatencySource =
              totalClientMs !== null && t1Info !== undefined
                ? t1Info.source
                : null;
            if (
              totalClientMs !== null &&
              clientLatencySource !== null &&
              !rt.userEnded &&
              ws.readyState === WebSocket.OPEN
            ) {
              ws.send(
                JSON.stringify({
                  type: "client_turn_metrics",
                  turn_id: msg.turn_id,
                  total_client_ms: totalClientMs,
                  client_latency_source: clientLatencySource,
                }),
              );
            }
            if (this.#mounted) {
              const entry: TurnLatencyEntry = {
                turnId: msg.turn_id,
                t0Seq: msg.t0_seq,
                totalServerMs: msg.total_ms,
                totalClientMs,
                clientLatencySource,
                outcome: msg.outcome,
              };
              const existingIdx = this.#snapshot.turnLatencies.findIndex(
                (item) => item.turnId === msg.turn_id,
              );
              const nextLatencies =
                existingIdx >= 0
                  ? this.#snapshot.turnLatencies.map((item, idx) =>
                      idx === existingIdx ? entry : item,
                    )
                  : [...this.#snapshot.turnLatencies, entry];
              // Keep the parsed event with no changed field (the waterfall reads it).
              const metricsIdx = this.#snapshot.turnMetrics.findIndex(
                (item) => item.turn_id === msg.turn_id,
              );
              const nextMetrics =
                metricsIdx >= 0
                  ? this.#snapshot.turnMetrics.map((item, idx) =>
                      idx === metricsIdx ? msg : item,
                    )
                  : [...this.#snapshot.turnMetrics, msg];
              const nextCaptions =
                msg.interrupted || msg.outcome === "interrupted"
                  ? markAgentCaptionInterrupted(
                      this.#snapshot.captions,
                      msg.turn_id,
                    )
                  : this.#snapshot.captions;
              this.#setSnapshot({
                turnLatencies: nextLatencies,
                turnMetrics: nextMetrics,
                ...(nextCaptions !== this.#snapshot.captions
                  ? { captions: nextCaptions }
                  : {}),
              });
            }
            return;
          }
          case "call_ended": {
            // After a user end, the close handler already set the end reason.
            if (rt.userEnded && rt.ws !== ws) {
              return;
            }
            if (this.#mounted) {
              const failedBeforeReady =
                !rt.sessionReady && msg.reason === "internal_error";
              this.#setSnapshot({
                endReason: msg.reason,
                serverState: "ENDED",
                activeTool: null,
                ...(failedBeforeReady
                  ? {
                      errorMessage: "Couldn't connect",
                      errorRecoverable: false,
                    }
                  : {}),
              });
            }
            return;
          }
          case "error": {
            if (!rt.sessionReady) {
              startErrorCode = msg.code;
            }
            if (this.#mounted) {
              this.#setSnapshot({
                errorMessage: `${msg.code}: ${msg.message}`,
                errorRecoverable: msg.recoverable,
              });
            }
            return;
          }
        }
      };

      ws.onerror = () => {
        if (this.#mounted && !rt.userEnded) {
          this.#setSnapshot(
            rt.sessionReady
              ? { errorMessage: "WebSocket error occurred.", errorRecoverable: false }
              : { refusal: connectionFailedView(startErrorCode) },
          );
        }
      };

      ws.onclose = () => {
        // A close before session_ready can come with no error event.
        const failedToConnect = !rt.sessionReady && !rt.userEnded;
        rt.sessionReady = false;
        if (rt.closeTimeoutId !== null) {
          clearTimeout(rt.closeTimeoutId);
          rt.closeTimeoutId = null;
        }
        rt.ws = null;
        void this.#cleanupMediaAndAudio();
        this.#syncTelemetry(
          this.#mounted
            ? {
                connectionStatus: "disconnected",
                serverState: "ENDED",
                activeTool: null,
                ...(failedToConnect ? { refusal: connectionFailedView(startErrorCode) } : {}),
                ...(rt.userEnded && this.#snapshot.endReason === null
                  ? { endReason: "user_end_call" as const }
                  : {}),
              }
            : undefined,
        );
      };
    } catch (err) {
      if (this.#runtime !== rt) {
        // The user ended this start and started a new call. The late failure is not of the new call.
        return;
      }
      this.#closeSocketNow(1000, "setup_failed");
      await this.#cleanupMediaAndAudio();
      let failure: Partial<VoiceCallSnapshot>;
      if (err instanceof CallRefusedError) {
        failure = rt.userEnded ? {} : { refusal: err.view };
      } else {
        failure = {
          errorMessage: err instanceof Error ? err.message : "Failed to start voice call.",
          errorRecoverable: false,
        };
      }
      this.#syncTelemetry(
        this.#mounted ? { connectionStatus: "disconnected", ...failure } : undefined,
      );
    }
  };

  #getArmedTurnId(): number | null {
    const rt = this.#runtime;
    if (
      this.#snapshot.echoMode ||
      !rt.sessionReady ||
      rt.userEnded ||
      this.#snapshot.endReason !== null
    ) {
      return null;
    }
    const activeTurnId = rt.streamGate.getCounters().activeTurnId;
    if (activeTurnId === null) {
      return null;
    }
    if (
      rt.playbackDoneSentTurns.has(activeTurnId) ||
      rt.interruptedSentTurns.has(activeTurnId)
    ) {
      return null;
    }
    const kind = rt.audioKindByTurn.get(activeTurnId);
    if (kind !== "ack" && kind !== "reply") {
      return null;
    }
    return activeTurnId;
  }

  #rampPlaybackGain(target: number, durationSec = BARGE_IN_GAIN_RAMP_SEC): void {
    const rt = this.#runtime;
    const gainNode = rt.playbackGain;
    if (!gainNode) {
      return;
    }
    const param = gainNode.gain as AudioParam & {
      cancelScheduledValues?: (startTime: number) => AudioParam;
      setValueAtTime?: (value: number, startTime: number) => AudioParam;
      linearRampToValueAtTime?: (value: number, endTime: number) => AudioParam;
    };
    const ctx = rt.playbackCtx;
    if (
      ctx &&
      typeof param.cancelScheduledValues === "function" &&
      typeof param.setValueAtTime === "function" &&
      typeof param.linearRampToValueAtTime === "function"
    ) {
      const now = ctx.currentTime;
      param.cancelScheduledValues(now);
      param.setValueAtTime(param.value, now);
      param.linearRampToValueAtTime(target, now + durationSec);
      return;
    }
    param.value = target;
  }

  #restorePlaybackGainIfNeeded(): void {
    const rt = this.#runtime;
    // In a pause, audio of the paused turn goes to the worklet, but the gain stays 0.
    if (!rt.playbackGainMutedForBargeIn || rt.bargeInPause !== null) {
      return;
    }
    rt.playbackGainMutedForBargeIn = false;
    if (!this.#snapshot.outputMuted) {
      this.#rampPlaybackGain(1, BARGE_IN_GAIN_RAMP_SEC);
    }
  }

  /** Sends one mic frame, or silence of the same length for a frame that is only an echo. */
  #sendMicFrame(ws: WebSocket, frame: CapturedFrame, masked: boolean): void {
    const rt = this.#runtime;
    const sentSeq = rt.framesSent;
    // The time of the capture, so that the latency telemetry includes the wait in the echo mask.
    rt.sentAtMs.set(sentSeq, frame.capturedAt);
    if (rt.sentAtMs.size > MAX_SENT_TIMESTAMPS) {
      const oldestKey = rt.sentAtMs.keys().next().value;
      if (oldestKey !== undefined) {
        rt.sentAtMs.delete(oldestKey);
      }
    }
    ws.send(masked ? new Uint8Array(frame.bytes.length) : frame.bytes);
    rt.framesSent = sentSeq + 1;
    rt.wsBufferedAmount = ws.bufferedAmount;
    if (ws.bufferedAmount > rt.maxWsBufferedAmount) {
      rt.maxWsBufferedAmount = ws.bufferedAmount;
    }
  }

  #handleVadSpeechStart(): void {
    if (this.#getArmedTurnId() === null) {
      return;
    }
    this.#runtime.clientVadTriggersDuringPlayback += 1;
    this.#syncTelemetry();
  }

  #handleVadMisfire(): void {
    this.#runtime.echoSpeech = null;
    if (this.#getArmedTurnId() === null) {
      return;
    }
    this.#runtime.clientVadMisfiresDuringPlayback += 1;
    this.#syncTelemetry();
  }

  #handleVadSpeechRealStart(): void {
    const rt = this.#runtime;
    const detectedAt = performance.now();
    rt.echoSpeech = null;
    rt.openSpeechStartAt = null;
    const start = this.#examineSpeechStart();
    if (start === "caller") {
      this.#startBargeIn(detectedAt);
    } else if (start === "open") {
      rt.openSpeechStartAt = detectedAt;
    } else {
      this.#startEchoSpeech(start.delayMs);
    }
  }

  /** The caller connected or removed a device, for example headphones: the known echo can be gone. */
  readonly #onDeviceChange = (): void => {
    this.#runtime.echoMask.forgetEcho();
    this.#runtime.echoFinder.forget();
    this.#runtime.storedEchoDelayMs = null;
    clearEchoDelay();
    // With no known echo, a speech start that waits for a result is the caller.
    const startedAt = this.#runtime.openSpeechStartAt;
    if (startedAt !== null) {
      this.#runtime.openSpeechStartAt = null;
      this.#startBargeIn(startedAt);
    }
  };

  /**
   * The echo test at a speech start (see ./echo-guard.ts). With no confirmed echo, one test can be
   * too weak for a decision. Then the start is "open", and #findEcho gives the result.
   */
  #examineSpeechStart(): { readonly delayMs: number } | "caller" | "open" {
    const rt = this.#runtime;
    if (this.#snapshot.echoMode || rt.bargeInPause !== null) {
      return "caller";
    }
    // The echo of the last words can start after the end of the reply. No reply can stop then, but
    // the mask and the hint must know of the echo.
    if (
      this.#getArmedTurnId() === null &&
      !hasPlayedSound(rt.playedHistory, 0, ECHO_MAX_DELAY_MS)
    ) {
      return "caller";
    }
    // With a confirmed echo, only a sound that is clearly the caller stops the agent at once. An
    // unclear sound is the caller if the caller spoke directly before it.
    const mic = rt.micHistory.tail(ECHO_WINDOW_SAMPLES);
    const played = rt.playedHistory.tail(ECHO_REFERENCE_SAMPLES);
    const knownDelayMs = rt.echoMask.delayMs;
    if (knownDelayMs !== null) {
      const kind = classifySound(mic, matchAtDelay(mic, played, knownDelayMs));
      if (kind === "echo" || (kind === "unclear" && !rt.echoMask.hasCallerNow)) {
        return { delayMs: knownDelayMs };
      }
    }
    if (rt.echoMask.hasCallerNow) {
      return "caller";
    }
    const match = detectEcho(mic, played, rt.lastEchoDelayMs);
    if (match.isEcho) {
      return { delayMs: match.delayMs };
    }
    // In standby the echo is gone, so the caller does not wait.
    const isOpen =
      knownDelayMs === null &&
      !rt.echoMask.isStandby &&
      this.#getArmedTurnId() !== null &&
      rt.echoFinder.openSpeechStart(match, rt.micHistory, rt.playedHistory);
    return isOpen ? "open" : "caller";
  }

  /** The speech started as an echo: the playback goes on, and #followEchoSpeech examines the rest. */
  #startEchoSpeech(delayMs: number): void {
    const rt = this.#runtime;
    rt.echoMask.observeEcho(delayMs);
    rt.echoSpeech = {
      follower: new EchoFollower(delayMs),
      framesSinceTest: 0,
    };
    rt.echoOnsetCount += 1;
    rt.lastEchoDelayMs = delayMs;
    this.#syncTelemetry();
  }

  /** One mic frame came in a call with no confirmed echo, or while a speech start is open. */
  #findEcho(): void {
    const rt = this.#runtime;
    const isDelayKnown = rt.echoMask.delayMs !== null;
    if (this.#snapshot.echoMode || (isDelayKnown && rt.openSpeechStartAt === null)) {
      return;
    }
    const result = rt.echoFinder.push(rt.micHistory, rt.playedHistory);
    if (result === null) {
      return;
    }
    if (result.kind === "echo" && result.isConfirmed && !isDelayKnown) {
      rt.echoMask.confirmEcho(result.delayMs);
    }
    const startedAt = rt.openSpeechStartAt;
    if (startedAt === null) {
      return;
    }
    rt.openSpeechStartAt = null;
    if (result.kind === "echo") {
      this.#startEchoSpeech(result.delayMs);
    } else {
      this.#startBargeIn(startedAt);
    }
  }

  /** Stores the confirmed delay for the next call. */
  #storeEchoDelay(): void {
    const rt = this.#runtime;
    const delayMs = rt.echoMask.delayMs;
    const storedMs = rt.storedEchoDelayMs;
    if (
      delayMs !== null &&
      (storedMs === null || Math.abs(delayMs - storedMs) > ECHO_DELAY_TOLERANCE_MS)
    ) {
      rt.storedEchoDelayMs = delayMs;
      saveEchoDelay(delayMs, Date.now());
    }
  }

  /** The end of a call: removes the delay of an earlier call if this call had no echo. */
  #clearUnusedEchoHint(): void {
    const rt = this.#runtime;
    const playedMs = [...rt.playedSamplesByTurn.values()].reduce((sum, n) => sum + n, 0) / 24;
    if (
      !this.#snapshot.echoMode &&
      rt.echoFinder.hintMs !== null &&
      rt.storedEchoDelayMs === null &&
      rt.echoOnsetCount === 0 &&
      playedMs >= ECHO_HINT_TRIAL_MS
    ) {
      clearEchoDelay();
    }
  }

  /** One mic frame came. If the caller speaks now in the speech that started as an echo, barge in. */
  #followEchoSpeech(): void {
    const rt = this.#runtime;
    const speech = rt.echoSpeech;
    if (speech === null) {
      return;
    }
    // The caller can speak on into the next reply, and the client VAD gives no new speech start then.
    if (this.#getArmedTurnId() === null) {
      return;
    }
    speech.framesSinceTest += 1;
    if (speech.framesSinceTest < ECHO_FOLLOW_FRAMES) {
      return;
    }
    speech.framesSinceTest = 0;
    const detectedAt = performance.now();
    if (
      speech.follower.next(
        rt.micHistory.tail(ECHO_WINDOW_SAMPLES),
        rt.playedHistory.tail(ECHO_REFERENCE_SAMPLES),
      )
    ) {
      rt.echoSpeech = null;
      this.#startBargeIn(detectedAt);
    }
  }

  /** The caller speaks: stop the armed turn, or pause it in the two-stage mode. */
  #startBargeIn(detectedAt: number): void {
    this.#runtime.echoMask.observeCaller();
    if (this.#bargeIn.mode === "two-stage") {
      this.#handleTwoStageOnset(detectedAt, this.#bargeIn.commitLimitMs);
      return;
    }
    const turnId = this.#getArmedTurnId();
    if (turnId === null) {
      return;
    }

    const rt = this.#runtime;
    rt.interruptedSentTurns.add(turnId);
    rt.streamGate.markInterrupted(turnId);
    rt.playbackGainMutedForBargeIn = true;
    this.#rampPlaybackGain(0, BARGE_IN_GAIN_RAMP_SEC);
    rt.playbackNode?.port.postMessage({
      type: "interrupt",
      turnId,
    });

    const stopAt = performance.now();
    const detectToStopMs = Math.max(0, stopAt - detectedAt);
    this.#startInterruptSend(turnId, detectToStopMs);
  }

  /**
   * The end of the local stop: telemetry, then the WebSocket interrupt after the worklet
   * "interrupted" reply (or after the 20 ms fallback).
   */
  #startInterruptSend(turnId: number, detectToStopMs: number): void {
    const rt = this.#runtime;
    rt.bargeInCount += 1;
    rt.lastDetectToStopMs = detectToStopMs;
    rt.playbackTurnId = null;
    rt.playbackBufferedMs = 0;

    if (!rt.playbackNode) {
      const fallbackPlayedSamples = rt.playedSamplesByTurn.get(turnId) ?? 0;
      this.#sendInterruptMessage(turnId, fallbackPlayedSamples, detectToStopMs);
      this.#syncTelemetry();
      return;
    }

    const fallbackTimerId = setTimeout(() => {
      const fallbackPlayedSamples = rt.playedSamplesByTurn.get(turnId) ?? 0;
      this.#sendInterruptMessage(turnId, fallbackPlayedSamples, detectToStopMs);
    }, INTERRUPT_PLAYED_SAMPLES_WAIT_MS);
    rt.pendingInterrupts.set(turnId, {
      detectToStopMs,
      fallbackTimerId,
    });
    this.#syncTelemetry();
  }

  /**
   * Two-stage onset: pause the playback of the armed turn and start the commit timer.
   * A second onset in the pause changes nothing (decideBargeIn gives "none").
   */
  #handleTwoStageOnset(detectedAt: number, commitLimitMs: number): void {
    const rt = this.#runtime;
    if (rt.bargeInPause !== null) {
      this.#applyBargeInEvent({ kind: "onset", atMs: detectedAt });
      return;
    }
    const turnId = this.#getArmedTurnId();
    if (turnId === null) {
      return;
    }
    const decision = decideBargeIn(
      INITIAL_BARGE_IN_STATE,
      { kind: "onset", atMs: detectedAt },
      commitLimitMs,
    );
    if (decision.action !== "pause" || decision.state.phase !== "paused") {
      return;
    }
    const onsetAtMs = decision.state.onsetAtMs;

    this.#rampPlaybackGain(0, BARGE_IN_GAIN_RAMP_SEC);
    rt.playbackNode?.port.postMessage({
      type: "pause",
      turnId,
    });
    const stopAt = performance.now();
    const commitTimerId = setTimeout(() => {
      this.#applyBargeInEvent({
        kind: "time",
        atMs: Math.max(performance.now(), onsetAtMs + commitLimitMs),
      });
    }, commitLimitMs);
    rt.bargeInPause = {
      turnId,
      state: decision.state,
      detectToStopMs: Math.max(0, stopAt - detectedAt),
      pausedAtMs: stopAt,
      pausedPlayedSamples: null,
      commitTimerId,
    };
  }

  #handleVadSpeechEnd(): void {
    this.#runtime.echoSpeech = null;
    if (this.#bargeIn.mode !== "two-stage") {
      return;
    }
    this.#applyBargeInEvent({ kind: "speech_end", atMs: performance.now() });
  }

  /** Gives one event of the paused turn to decideBargeIn and does its action. */
  #applyBargeInEvent(event: BargeInEvent): void {
    const pause = this.#runtime.bargeInPause;
    if (pause === null || this.#bargeIn.mode !== "two-stage") {
      return;
    }
    const decision = decideBargeIn(
      pause.state,
      event,
      this.#bargeIn.commitLimitMs,
    );
    if (decision.action === "commit") {
      this.#commitPausedBargeIn();
      return;
    }
    if (decision.action === "continue") {
      this.#continuePausedBargeIn();
      return;
    }
    pause.state = decision.state;
  }

  /** Removes the pause state and stops its commit timer. Gives the removed pause. */
  #takeBargeInPause(): BargeInPause | null {
    const rt = this.#runtime;
    const pause = rt.bargeInPause;
    if (pause === null) {
      return null;
    }
    clearTimeout(pause.commitTimerId);
    rt.bargeInPause = null;
    return pause;
  }

  /**
   * Commit: the stop of the one-stage barge-in for the paused turn. The worklet "interrupt"
   * removes the kept audio. detect_to_stop_ms is the time from the detection to the pause.
   * The gain is 0 since the pause and stays 0 until the audio of the next turn.
   */
  #commitPausedBargeIn(): void {
    const pause = this.#takeBargeInPause();
    if (pause === null) {
      return;
    }
    const rt = this.#runtime;
    const turnId = pause.turnId;
    rt.interruptedSentTurns.add(turnId);
    rt.streamGate.markInterrupted(turnId);
    rt.playbackGainMutedForBargeIn = true;
    rt.playbackNode?.port.postMessage({
      type: "interrupt",
      turnId,
    });
    this.#startInterruptSend(turnId, pause.detectToStopMs);
  }

  /**
   * Continue: the playback starts again at the first sample that was not played, and the
   * server gets resume (ResumeEventSchema of @amadeus/protocol).
   */
  #continuePausedBargeIn(): void {
    const pause = this.#takeBargeInPause();
    if (pause === null) {
      return;
    }
    const rt = this.#runtime;
    const turnId = pause.turnId;
    rt.playbackNode?.port.postMessage({
      type: "resume",
      turnId,
    });
    if (!this.#snapshot.outputMuted) {
      this.#rampPlaybackGain(1, BARGE_IN_GAIN_RAMP_SEC);
    }
    const playedSamples =
      pause.pausedPlayedSamples ?? rt.playedSamplesByTurn.get(turnId) ?? 0;
    const pausedMs = Math.max(0, performance.now() - pause.pausedAtMs);
    const ws = rt.ws;
    if (!rt.userEnded && ws && ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: "resume",
          turn_id: turnId,
          played_ms: playedSamples / 24,
          paused_ms: pausedMs,
        }),
      );
    }
    this.#maybeSendPlaybackDone(turnId);
  }

  /**
   * If audio of a different turn starts in a pause, the pause ends with no message for the
   * paused turn. The gain then comes back with the audio of the new turn.
   */
  #dropPauseForOtherTurn(turnId: number): void {
    const pause = this.#runtime.bargeInPause;
    if (pause === null || pause.turnId === turnId) {
      return;
    }
    this.#takeBargeInPause();
    this.#runtime.playbackGainMutedForBargeIn = true;
  }

  #sendInterruptMessage(
    turnId: number,
    playedSamples: number,
    detectToStopMs: number,
  ): void {
    const rt = this.#runtime;
    const pending = rt.pendingInterrupts.get(turnId);
    if (pending) {
      clearTimeout(pending.fallbackTimerId);
      rt.pendingInterrupts.delete(turnId);
    }
    if (rt.userEnded) {
      return;
    }
    const ws = rt.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return;
    }
    ws.send(
      JSON.stringify({
        type: "interrupt",
        turn_id: turnId,
        played_ms: playedSamples / 24,
        detect_to_stop_ms: detectToStopMs,
      }),
    );
    if (this.#mounted) {
      const nextCaptions = markAgentCaptionInterrupted(
        this.#snapshot.captions,
        turnId,
      );
      if (nextCaptions !== this.#snapshot.captions) {
        this.#setSnapshot({ captions: nextCaptions });
      }
    }
  }

  #maybeSendPlaybackDone(turnId: number): void {
    const rt = this.#runtime;
    if (
      rt.userEnded ||
      rt.playbackDoneSentTurns.has(turnId) ||
      rt.interruptedSentTurns.has(turnId) ||
      rt.bargeInPause?.turnId === turnId
    ) {
      return;
    }
    const requiredSamples = rt.requiredPlaybackSamplesByTurn.get(turnId);
    if (requiredSamples === undefined) {
      return;
    }
    const playedSamples = rt.playedSamplesByTurn.get(turnId) ?? 0;
    if (playedSamples < requiredSamples) {
      return;
    }
    const ws = rt.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return;
    }
    rt.playbackDoneSentTurns.add(turnId);
    ws.send(
      JSON.stringify({
        type: "playback_done",
        turn_id: turnId,
        played_ms: playedSamples / 24,
      }),
    );
  }

  /**
   * Starts the one timer of the call for the automatic second GET (a null summary).
   * It does nothing if the call used its timer before or the view shows a different session.
   */
  #scheduleSummaryRefetch(sessionId: string, token: string | null): void {
    if (
      this.#summaryRefetchUsed ||
      !this.#mounted ||
      this.#snapshot.sessionId !== sessionId
    ) {
      return;
    }
    this.#summaryRefetchUsed = true;
    this.#summaryRefetchTimer = setTimeout(() => {
      this.#summaryRefetchTimer = null;
      if (!this.#isSummaryRefetchTarget(sessionId)) {
        return;
      }
      // The summary request has its own cost, so the cost loads again after each result of the refetch.
      void this.#refetchSummary(sessionId, token).then(() =>
        this.#requestCallCost(sessionId, token),
      );
    }, SUMMARY_REFETCH_DELAY_MS);
  }

  #clearSummaryRefetch(): void {
    if (this.#summaryRefetchTimer !== null) {
      clearTimeout(this.#summaryRefetchTimer);
      this.#summaryRefetchTimer = null;
    }
  }

  /** True when the loaded transcript of this session still has `summary: null`. */
  #isSummaryRefetchTarget(sessionId: string): boolean {
    const snap = this.#snapshot;
    return (
      this.#mounted &&
      snap.sessionId === sessionId &&
      snap.transcriptStatus === "loaded" &&
      snap.transcriptData?.summary === null
    );
  }

  /**
   * The automatic second GET. It is silent: no loading state, no error and no console output.
   * It changes the snapshot only for a valid body with a summary object.
   */
  async #refetchSummary(sessionId: string, token: string | null): Promise<void> {
    try {
      const res = await fetch(sessionUrl(sessionId, token));
      if (!res.ok) {
        return;
      }
      const raw: unknown = await res.json();
      const parsed = GetSessionResponseSchema.safeParse(raw);
      if (
        !parsed.success ||
        parsed.data.summary === null ||
        parsed.data.summary === undefined
      ) {
        return;
      }
      const snap = this.#snapshot;
      if (
        !this.#mounted ||
        snap.sessionId !== sessionId ||
        snap.transcriptStatus !== "loaded"
      ) {
        return;
      }
      this.#setSnapshot({ transcriptData: parsed.data });
    } catch {
      // A failed automatic request keeps the snapshot. The user can load the transcript again.
    }
  }

  /**
   * Sends one GET /sessions/:id/cost and aborts an older open one. It sends nothing if the view shows
   * a different session. It is silent: no loading state, no error text and no console output.
   * A failure keeps an earlier cost, and an aborted request changes no state.
   */
  async #requestCallCost(sessionId: string, token: string | null): Promise<void> {
    if (!this.#mounted || this.#snapshot.sessionId !== sessionId) {
      return;
    }
    this.#abortCostRequest();
    const request = new AbortController();
    this.#costRequest = request;
    const result = await loadCallCost(
      sessionId,
      createSessionDataFetcher(sessionId, token),
      request.signal,
    );
    if (request.signal.aborted) {
      return;
    }
    this.#costRequest = null;
    if (result.kind === "ready") {
      this.#setSnapshot({ callCost: { kind: "ready", cost: result.cost } });
    } else if (this.#snapshot.callCost.kind === "idle") {
      this.#setSnapshot({ callCost: { kind: "none" } });
    }
  }

  #abortCostRequest(): void {
    this.#costRequest?.abort();
    this.#costRequest = null;
  }

  #setSnapshot(patch: Partial<VoiceCallSnapshot>, forceNotify = false): void {
    if (!forceNotify && !this.#mounted) {
      return;
    }
    this.#snapshot = {
      ...this.#snapshot,
      ...patch,
    };
    this.#emit();
  }

  #syncTelemetry(patch?: Partial<VoiceCallSnapshot>): void {
    if (!this.#mounted) {
      return;
    }
    const rt = this.#runtime;
    const gateCounters = rt.streamGate.getCounters();
    const telemetry: CallTelemetry = {
      captureSampleRate: rt.captureSampleRate,
      inputChannels: rt.inputChannels,
      framesSent: rt.framesSent,
      captureSeqGaps: rt.captureSeqGaps,
      preReadyDropped: rt.preReadyDropped,
      startDelayMs: rt.startDelayMs,
      driftFrames: rt.driftFrames,
      minDriftFrames: rt.minDriftFrames,
      maxDriftFrames: rt.maxDriftFrames,
      playbackFramesReceived: gateCounters.framesAccepted,
      playbackSeqGaps: gateCounters.seqGaps,
      playbackDuplicates: gateCounters.duplicates,
      playbackTurnId: rt.playbackTurnId,
      playbackBufferedMs: rt.playbackBufferedMs,
      playbackPlayedMs: rt.playbackPlayedMs,
      playbackUnderruns: rt.playbackUnderruns,
      playbackOverflows: rt.playbackOverflows,
      playbackWindowRmsDb: rt.playbackWindowRmsDb,
      playbackMaxWindowRmsDb: rt.playbackMaxWindowRmsDb,
      wsBufferedAmount: rt.wsBufferedAmount,
      maxWsBufferedAmount: rt.maxWsBufferedAmount,
      clientVadTriggersDuringPlayback: rt.clientVadTriggersDuringPlayback,
      clientVadMisfiresDuringPlayback: rt.clientVadMisfiresDuringPlayback,
      bargeInCount: rt.bargeInCount,
      lastDetectToStopMs: rt.lastDetectToStopMs,
      echoOnsetCount: rt.echoOnsetCount,
      lastEchoDelayMs: rt.lastEchoDelayMs,
      outputDeviceType: rt.outputDeviceType,
    };
    this.#snapshot = {
      ...this.#snapshot,
      ...patch,
      telemetry,
    };
    this.#emit();
  }

  #emit(): void {
    for (const listener of this.#listeners) {
      listener();
    }
  }

  #closeSocketNow(code: number, reason: string): void {
    const rt = this.#runtime;
    if (rt.closeTimeoutId !== null) {
      clearTimeout(rt.closeTimeoutId);
      rt.closeTimeoutId = null;
    }
    const ws = rt.ws;
    if (ws) {
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        ws.close(code, reason);
      }
    }
  }

  async #cleanupMediaAndAudio(): Promise<void> {
    const rt = this.#runtime;
    this.#clearUnusedEchoHint();

    rt.micTap?.disconnect();
    rt.micTap = null;
    rt.agentTap?.disconnect();
    rt.agentTap = null;

    if (rt.driftIntervalId !== null) {
      clearInterval(rt.driftIntervalId);
      rt.driftIntervalId = null;
    }

    for (const pending of rt.pendingInterrupts.values()) {
      clearTimeout(pending.fallbackTimerId);
    }
    rt.pendingInterrupts.clear();

    // The end of the call, an unmount or a socket close in a pause: no resume and no interrupt.
    if (rt.bargeInPause !== null) {
      clearTimeout(rt.bargeInPause.commitTimerId);
      rt.bargeInPause = null;
    }

    const vadDetector = rt.vadDetector;
    rt.vadDetector = null;
    if (vadDetector) {
      try {
        await vadDetector.destroy();
      } catch {
        // Ignore VAD destroy errors.
      }
    }

    if (rt.captureNode) {
      try {
        rt.captureNode.port.postMessage({ type: "stop" });
      } catch {
        // Port may already be closed.
      }
      rt.captureNode.port.onmessage = null;
      rt.captureNode.disconnect();
      rt.captureNode = null;
    }

    if (rt.sourceNode) {
      rt.sourceNode.disconnect();
      rt.sourceNode = null;
    }

    if (rt.captureSilentGain) {
      rt.captureSilentGain.disconnect();
      rt.captureSilentGain = null;
    }

    if (rt.playbackNode) {
      try {
        rt.playbackNode.port.postMessage({ type: "stop" });
      } catch {
        // Port may already be closed.
      }
      rt.playbackNode.port.onmessage = null;
      rt.playbackNode.disconnect();
      rt.playbackNode = null;
    }

    if (rt.playbackGain) {
      rt.playbackGain.disconnect();
      rt.playbackGain = null;
    }

    navigator.mediaDevices?.removeEventListener?.("devicechange", this.#onDeviceChange);
    if (rt.mediaStream) {
      for (const track of rt.mediaStream.getTracks()) {
        track.stop();
      }
      rt.mediaStream = null;
    }

    const captureCtx = rt.captureCtx;
    rt.captureCtx = null;
    if (captureCtx) {
      try {
        await captureCtx.close();
      } catch {
        // Ignore close errors.
      }
    }

    const playbackCtx = rt.playbackCtx;
    rt.playbackCtx = null;
    if (playbackCtx) {
      try {
        await playbackCtx.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}
