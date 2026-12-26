import type { SessionMode } from "@amadeus/protocol";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import {
  VoiceCallController,
  computeDriftFrames,
  resolveClientTimezone,
  resolveInitialMode,
  type ActiveToolStatus,
  type AgentCaption,
  type AgentSentencePart,
  type CallTelemetry,
  type CaptionItem,
  type ClientLatencySource,
  type ConnectionStatus,
  type TranscriptLoadStatus,
  type TurnLatencyEntry,
  type UserFinalCaption,
  type UserPartialCaption,
  type VoiceCallSnapshot,
} from "./controller.js";
import type { SessionDataFetcher } from "./session-data.js";

export {
  VoiceCallController,
  computeDriftFrames,
  resolveClientTimezone,
  resolveInitialMode,
  type ActiveToolStatus,
  type AgentCaption,
  type AgentSentencePart,
  type CallTelemetry,
  type CaptionItem,
  type ClientLatencySource,
  type ConnectionStatus,
  type TranscriptLoadStatus,
  type TurnLatencyEntry,
  type UserFinalCaption,
  type UserPartialCaption,
  type VoiceCallSnapshot,
};

export interface UseVoiceCallOptions {
  readonly mode?: SessionMode;
  readonly echoMode?: boolean;
}

export interface UseVoiceCallResult extends VoiceCallSnapshot {
  readonly startCall: () => Promise<void>;
  readonly endCall: () => void;
  readonly toggleMute: () => void;
  readonly setMode: (mode: SessionMode) => void;
  readonly dismissError: () => void;
  readonly loadTranscript: () => Promise<void>;
  readonly readLevels: () => { mic: number; agent: number };
  /** A fetcher for the data routes of the current session, or null. See VoiceCallController. */
  readonly getSessionDataFetcher: () => SessionDataFetcher | null;
}

/**
 * Thin React hook subscribing to a VoiceCallController instance.
 */
export function useVoiceCall(
  options: UseVoiceCallOptions = {},
): UseVoiceCallResult {
  const [controller] = useState(() => new VoiceCallController(options));
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  useEffect(() => {
    controller.mount();
    return () => {
      controller.unmount();
    };
  }, [controller]);

  const startCall = useCallback(() => controller.startCall(), [controller]);
  const endCall = useCallback(() => controller.endCall(), [controller]);
  const toggleMute = useCallback(() => controller.toggleMute(), [controller]);
  const setMode = useCallback(
    (mode: SessionMode) => controller.setMode(mode),
    [controller],
  );
  const dismissError = useCallback(
    () => controller.dismissError(),
    [controller],
  );
  const loadTranscript = useCallback(
    () => controller.loadTranscript(),
    [controller],
  );
  const getSessionDataFetcher = useCallback(
    () => controller.getSessionDataFetcher(),
    [controller],
  );

  return {
    ...snapshot,
    startCall,
    endCall,
    toggleMute,
    setMode,
    dismissError,
    loadTranscript,
    readLevels: controller.readLevels,
    getSessionDataFetcher,
  };
}
