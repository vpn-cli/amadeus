import {
  PROTOCOL_VERSION,
  ServerJsonEventSchema,
  type EndReason,
  type SessionState,
} from "@amadeus/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { assertValidMicFrameBytes, decodeServerAudioFrame } from "../audio/audio-codec.js";
import type { CaptureWorkletOutboundMessage } from "../audio/capture.worklet.js";
import captureWorkletUrl from "../audio/capture.worklet.js?worker&url";
import {
  PLAYBACK_SAMPLE_RATE,
  PlaybackStreamGate,
} from "../audio/jitter-buffer.js";
import type { PlaybackWorkletOutboundMessage } from "../audio/playback.worklet.js";
import playbackWorkletUrl from "../audio/playback.worklet.js?worker&url";

export type ConnectionStatus =
  | "idle"
  | "requesting_mic"
  | "connecting"
  | "connected"
  | "disconnected";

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
}

export interface UseVoiceCallOptions {
  readonly echoMode?: boolean;
}

export interface UseVoiceCallResult {
  readonly echoMode: boolean;
  readonly connectionStatus: ConnectionStatus;
  readonly serverState: SessionState;
  readonly sessionId: string | null;
  readonly endReason: EndReason | null;
  readonly errorMessage: string | null;
  readonly outputMuted: boolean;
  readonly telemetry: CallTelemetry;
  readonly startCall: () => Promise<void>;
  readonly endCall: () => void;
  readonly toggleMute: () => void;
}

const FRAME_MS = 20;
const DRIFT_INTERVAL_MS = 1000;
const END_CALL_CLOSE_TIMEOUT_MS = 300;

const INITIAL_TELEMETRY: CallTelemetry = {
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
};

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
  driftIntervalId: ReturnType<typeof setInterval> | null;
  closeTimeoutId: ReturnType<typeof setTimeout> | null;
  streamGate: PlaybackStreamGate;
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
    driftIntervalId: null,
    closeTimeoutId: null,
    streamGate: new PlaybackStreamGate(),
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
  };
}

export function useVoiceCall(
  options: UseVoiceCallOptions = {},
): UseVoiceCallResult {
  const echoMode = options.echoMode ?? true;
  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>("idle");
  const [serverState, setServerState] = useState<SessionState>("IDLE");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [endReason, setEndReason] = useState<EndReason | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [outputMuted, setOutputMuted] = useState<boolean>(echoMode);
  const [telemetry, setTelemetry] = useState<CallTelemetry>(INITIAL_TELEMETRY);

  const outputMutedRef = useRef<boolean>(outputMuted);
  outputMutedRef.current = outputMuted;

  const runtimeRef = useRef<MutableRuntime>(createInitialRuntime());
  const mountedRef = useRef<boolean>(true);

  const syncTelemetry = useCallback(() => {
    if (!mountedRef.current) {
      return;
    }
    const rt = runtimeRef.current;
    const gateCounters = rt.streamGate.getCounters();
    setTelemetry({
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
    });
  }, []);

  const cleanupMediaAndAudio = useCallback(async () => {
    const rt = runtimeRef.current;

    if (rt.driftIntervalId !== null) {
      clearInterval(rt.driftIntervalId);
      rt.driftIntervalId = null;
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
  }, []);

  const closeSocketNow = useCallback((code: number, reason: string) => {
    const rt = runtimeRef.current;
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
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const rt = runtimeRef.current;
      rt.userEnded = true;
      closeSocketNow(1000, "unmount");
      void cleanupMediaAndAudio();
    };
  }, [cleanupMediaAndAudio, closeSocketNow]);

  const toggleMute = useCallback(() => {
    setOutputMuted((prev) => {
      const next = !prev;
      outputMutedRef.current = next;
      const gainNode = runtimeRef.current.playbackGain;
      if (gainNode) {
        gainNode.gain.value = next ? 0 : 1;
      }
      return next;
    });
  }, []);

  const endCall = useCallback(() => {
    const rt = runtimeRef.current;
    rt.userEnded = true;
    rt.sessionReady = false;

    const ws = rt.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: "end_call" }));
      } catch {
        // Fall through to socket close.
      }
      if (rt.closeTimeoutId === null) {
        rt.closeTimeoutId = setTimeout(() => {
          closeSocketNow(1000, "user_end_call");
        }, END_CALL_CLOSE_TIMEOUT_MS);
      }
    } else {
      closeSocketNow(1000, "user_end_call");
      setConnectionStatus("disconnected");
      setServerState("ENDED");
    }

    void cleanupMediaAndAudio();
    syncTelemetry();
  }, [cleanupMediaAndAudio, closeSocketNow, syncTelemetry]);

  const startCall = useCallback(async () => {
    const prevRt = runtimeRef.current;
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
      setErrorMessage(
        err instanceof Error
          ? `AudioContext initialization failed: ${err.message}`
          : "AudioContext initialization failed.",
      );
      return;
    }

    const rt = createInitialRuntime();
    rt.captureCtx = captureCtx;
    rt.playbackCtx = playbackCtx;
    rt.startClickPerfMs = performance.now();
    rt.captureSampleRate = captureCtx.sampleRate;
    runtimeRef.current = rt;

    setErrorMessage(null);
    setEndReason(null);
    setSessionId(null);
    setServerState("IDLE");
    setConnectionStatus("requesting_mic");
    syncTelemetry();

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
      await cleanupMediaAndAudio();
      if (mountedRef.current) {
        setConnectionStatus("idle");
        setErrorMessage(formatMicPermissionError(err));
      }
      return;
    }
    rt.mediaStream = stream;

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
      await cleanupMediaAndAudio();
      if (mountedRef.current) {
        setConnectionStatus("idle");
        setErrorMessage(
          err instanceof Error ? err.message : "AudioContext failed to resume.",
        );
      }
      return;
    }

    if (!mountedRef.current) {
      await cleanupMediaAndAudio();
      return;
    }

    setConnectionStatus("connecting");

    try {
      // Load worklets and create session.
      await Promise.all([
        captureCtx.audioWorklet.addModule(captureWorkletUrl),
        playbackCtx.audioWorklet.addModule(playbackWorkletUrl),
      ]);

      const sessionRes = await fetch("/sessions", { method: "POST" });
      if (!sessionRes.ok) {
        throw new Error(`POST /sessions failed (${sessionRes.status})`);
      }
      const sessionJson = (await sessionRes.json()) as { session_id?: unknown };
      if (
        typeof sessionJson.session_id !== "string" ||
        sessionJson.session_id.length === 0
      ) {
        throw new Error("POST /sessions returned an invalid session_id");
      }
      const createdSessionId = sessionJson.session_id;
      if (mountedRef.current) {
        setSessionId(createdSessionId);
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
      playbackGain.gain.value = outputMutedRef.current ? 0 : 1;

      rt.sourceNode = source;
      rt.captureNode = captureNode;
      rt.captureSilentGain = captureSilentGain;
      rt.playbackNode = playbackNode;
      rt.playbackGain = playbackGain;

      playbackNode.port.onmessage = (
        event: MessageEvent<PlaybackWorkletOutboundMessage>,
      ) => {
        const msg = event.data;
        if (!msg || msg.type !== "stats") {
          return;
        }
        rt.playbackTurnId = msg.turnId;
        rt.playbackBufferedMs = msg.bufferedSamples / 24;
        rt.playbackPlayedMs = msg.playedSamples / 24;
        rt.playbackUnderruns = msg.underruns;
        rt.playbackOverflows = msg.overflows;
        rt.playbackWindowRmsDb = msg.windowRmsDb;
        rt.playbackMaxWindowRmsDb = msg.maxWindowRmsDb;
        syncTelemetry();
      };

      playbackNode.connect(playbackGain);
      playbackGain.connect(playbackCtx.destination);

      const wsScheme = window.location.protocol === "https:" ? "wss:" : "ws:";
      const wsUrl = `${wsScheme}//${window.location.host}/ws/voice?session_id=${encodeURIComponent(createdSessionId)}`;
      const ws = new WebSocket(wsUrl);
      // F7: Force ArrayBuffer binary frames.
      ws.binaryType = "arraybuffer";
      rt.ws = ws;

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
          syncTelemetry();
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
            syncTelemetry();
          }

          // F5: Drop frames before session_ready and count them.
          if (!rt.sessionReady || ws.readyState !== WebSocket.OPEN) {
            rt.preReadyDropped += 1;
            return;
          }

          const frameBytes = assertValidMicFrameBytes(msg.pcm16Le);
          ws.send(frameBytes);
          rt.framesSent += 1;
          rt.wsBufferedAmount = ws.bufferedAmount;
          if (ws.bufferedAmount > rt.maxWsBufferedAmount) {
            rt.maxWsBufferedAmount = ws.bufferedAmount;
          }
        }
      };

      source.connect(captureNode);
      captureNode.connect(captureSilentGain);
      captureSilentGain.connect(captureCtx.destination);

      rt.driftIntervalId = setInterval(() => {
        const current = runtimeRef.current;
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
        syncTelemetry();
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
              if (outcome.flushed) {
                playbackNode.port.postMessage({
                  type: "flush",
                  turnId: outcome.turnId,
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
            if (mountedRef.current) {
              setErrorMessage(
                err instanceof Error
                  ? `Audio decode error: ${err.message}`
                  : "Audio decode error.",
              );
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
            if (mountedRef.current) {
              setConnectionStatus("connected");
            }
            syncTelemetry();
            return;
          }
          case "state": {
            if (mountedRef.current) {
              setServerState(msg.state);
            }
            return;
          }
          case "audio_start": {
            const outcome = rt.streamGate.onAudioStart(msg.turn_id, msg.seq);
            if (outcome.action === "flush") {
              playbackNode.port.postMessage({
                type: "flush",
                turnId: outcome.turnId,
              });
            }
            return;
          }
          case "call_ended": {
            if (mountedRef.current) {
              setEndReason(msg.reason);
              setServerState("ENDED");
            }
            return;
          }
          case "error": {
            if (mountedRef.current) {
              setErrorMessage(`${msg.code}: ${msg.message}`);
            }
            return;
          }
          default:
            return;
        }
      };

      ws.onerror = () => {
        if (mountedRef.current && !rt.userEnded) {
          setErrorMessage("WebSocket error occurred.");
        }
      };

      ws.onclose = () => {
        rt.sessionReady = false;
        if (rt.closeTimeoutId !== null) {
          clearTimeout(rt.closeTimeoutId);
          rt.closeTimeoutId = null;
        }
        rt.ws = null;
        void cleanupMediaAndAudio();
        if (mountedRef.current) {
          setConnectionStatus("disconnected");
          setServerState("ENDED");
        }
        syncTelemetry();
      };
    } catch (err) {
      closeSocketNow(1000, "setup_failed");
      await cleanupMediaAndAudio();
      if (mountedRef.current) {
        setConnectionStatus("disconnected");
        setErrorMessage(
          err instanceof Error ? err.message : "Failed to start voice call.",
        );
      }
      syncTelemetry();
    }
  }, [cleanupMediaAndAudio, closeSocketNow, syncTelemetry]);

  return {
    echoMode,
    connectionStatus,
    serverState,
    sessionId,
    endReason,
    errorMessage,
    outputMuted,
    telemetry,
    startCall,
    endCall,
    toggleMute,
  };
}
