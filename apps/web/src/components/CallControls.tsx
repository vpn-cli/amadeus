import type { ConnectionStatus } from "../call/useVoiceCall.js";
import { buttonPrimary, buttonSecondary } from "./ui.js";

export interface CallControlsProps {
  readonly echoMode: boolean;
  readonly connectionStatus: ConnectionStatus;
  readonly errorMessage: string | null;
  readonly errorRecoverable?: boolean;
  readonly onStartCall: () => void;
  readonly onEndCall: () => void;
  readonly onDismissError?: () => void;
}

export function CallControls({
  echoMode,
  connectionStatus,
  errorMessage,
  errorRecoverable = false,
  onStartCall,
  onEndCall,
  onDismissError,
}: CallControlsProps) {
  const isBusy =
    connectionStatus === "requesting_mic" ||
    connectionStatus === "connecting" ||
    connectionStatus === "connected";

  return (
    <section aria-label="Call controls" className="flex w-full flex-col items-center gap-4">
      {isBusy ? (
        <button
          type="button"
          data-testid="end-call-btn"
          onClick={onEndCall}
          className={`${buttonSecondary} px-7 py-3.5 text-base`}
        >
          End Call
        </button>
      ) : (
        <button
          type="button"
          data-testid="start-call-btn"
          data-orb-excite
          onClick={onStartCall}
          className={buttonPrimary}
        >
          {connectionStatus === "idle" ? "Start a call" : "Start a new call"}
        </button>
      )}

      {echoMode && (
        <p data-testid="echo-safety-note" className="max-w-md text-center text-sm text-muted">
          Echo mode starts muted to prevent speaker feedback. Use headphones before you unmute.
        </p>
      )}

      {errorMessage && (
        <div
          role={errorRecoverable ? "status" : "alert"}
          data-testid="error-banner"
          data-recoverable={String(errorRecoverable)}
          className={
            errorRecoverable
              ? "flex w-full items-center justify-between gap-3 rounded-md border border-line bg-surface px-4 py-3 text-sm text-text"
              : "w-full rounded-md border border-error bg-surface px-4 py-3 text-sm text-error"
          }
        >
          <span>{errorMessage}</span>
          {errorRecoverable && onDismissError && (
            <button
              type="button"
              data-testid="dismiss-error-btn"
              onClick={onDismissError}
              className="rounded-pill border border-line px-3 py-1 text-xs font-medium text-text hover:border-muted"
            >
              Dismiss
            </button>
          )}
        </div>
      )}
    </section>
  );
}
