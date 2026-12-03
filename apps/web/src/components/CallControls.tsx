import type { SessionMode } from "@amadeus/protocol";
import type { ConnectionStatus } from "../call/useVoiceCall.js";

export interface CallControlsProps {
  readonly mode?: SessionMode;
  readonly echoMode: boolean;
  readonly connectionStatus: ConnectionStatus;
  readonly outputMuted: boolean;
  readonly errorMessage: string | null;
  readonly onStartCall: () => void;
  readonly onEndCall: () => void;
  readonly onToggleMute: () => void;
  readonly onToggleMode?: () => void;
}

export function CallControls({
  mode,
  echoMode,
  connectionStatus,
  outputMuted,
  errorMessage,
  onStartCall,
  onEndCall,
  onToggleMute,
  onToggleMode,
}: CallControlsProps) {
  const isBusy =
    connectionStatus === "requesting_mic" ||
    connectionStatus === "connecting" ||
    connectionStatus === "connected";
  const resolvedMode: SessionMode = mode ?? (echoMode ? "echo" : "agent");

  const muteLabel = echoMode
    ? outputMuted
      ? "Unmute Echo Output"
      : "Mute Echo Output"
    : outputMuted
      ? "Unmute Output"
      : "Mute Output";

  return (
    <section className="space-y-3 rounded border border-slate-300 bg-white p-4">
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          data-testid="start-call-btn"
          disabled={isBusy}
          onClick={onStartCall}
          className="rounded bg-slate-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-40"
        >
          Start Call
        </button>

        <button
          type="button"
          data-testid="end-call-btn"
          disabled={!isBusy}
          onClick={onEndCall}
          className="rounded border border-slate-400 bg-white px-4 py-2 text-sm font-medium text-slate-900 disabled:opacity-40"
        >
          End Call
        </button>

        <button
          type="button"
          data-testid="mute-toggle-btn"
          onClick={onToggleMute}
          className="rounded border border-slate-400 bg-slate-100 px-3 py-2 text-sm font-medium text-slate-900"
        >
          {muteLabel}
        </button>

        {onToggleMode && (
          <button
            type="button"
            data-testid="mode-toggle-btn"
            data-mode={resolvedMode}
            disabled={isBusy}
            onClick={onToggleMode}
            className="ml-auto rounded border border-slate-300 bg-slate-50 px-2.5 py-1.5 font-mono text-xs text-slate-700 disabled:opacity-40"
          >
            Mode: {resolvedMode}
          </button>
        )}
      </div>

      {echoMode && (
        <p data-testid="echo-safety-note" className="text-xs text-slate-600">
          Echo mode starts muted to prevent speaker feedback. Use headphones before you unmute.
        </p>
      )}

      {errorMessage && (
        <div
          role="alert"
          data-testid="error-banner"
          className="rounded border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800"
        >
          {errorMessage}
        </div>
      )}
    </section>
  );
}
