import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import {
  VoiceCallController,
  computeDriftFrames,
  resolveClientTimezone,
  type CallTelemetry,
  type ConnectionStatus,
  type VoiceCallSnapshot,
} from "./controller.js";

export {
  VoiceCallController,
  computeDriftFrames,
  resolveClientTimezone,
  type CallTelemetry,
  type ConnectionStatus,
  type VoiceCallSnapshot,
};

export interface UseVoiceCallOptions {
  readonly echoMode?: boolean;
}

export interface UseVoiceCallResult extends VoiceCallSnapshot {
  readonly startCall: () => Promise<void>;
  readonly endCall: () => void;
  readonly toggleMute: () => void;
}

/**
 * Thin React hook subscribing to a VoiceCallController instance.
 */
export function useVoiceCall(
  options: UseVoiceCallOptions = {},
): UseVoiceCallResult {
  const [controller] = useState(
    () => new VoiceCallController({ echoMode: options.echoMode ?? true }),
  );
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

  return {
    ...snapshot,
    startCall,
    endCall,
    toggleMute,
  };
}
