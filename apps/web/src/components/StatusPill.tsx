import type { EndReason, SessionState } from "@amadeus/protocol";
import type { ConnectionStatus } from "../call/useVoiceCall.js";

export interface StatusPillProps {
  readonly connectionStatus: ConnectionStatus;
  readonly serverState: SessionState;
  readonly sessionId: string | null;
  readonly endReason: EndReason | null;
  /** True if the last start of a call failed before the call began. */
  readonly refused?: boolean;
}

const CONNECTION_LABELS: Record<ConnectionStatus, string> = {
  idle: "Idle",
  requesting_mic: "Requesting Mic",
  connecting: "Connecting",
  connected: "Connected",
  disconnected: "Disconnected",
};

/** A short sentence for the main status line. */
export function statusHeadline(
  connectionStatus: ConnectionStatus,
  serverState: SessionState,
): string {
  if (connectionStatus === "requesting_mic") {
    return "Waiting for the microphone";
  }
  if (connectionStatus === "connecting") {
    return "Connecting";
  }
  if (connectionStatus === "connected") {
    switch (serverState) {
      case "LISTENING":
        return "Listening";
      case "THINKING":
        return "Thinking";
      case "SPEAKING":
        return "Speaking";
      case "ENDED":
        return "Call ended";
      default:
        return "Getting ready";
    }
  }
  if (connectionStatus === "disconnected") {
    return "Call ended";
  }
  return "Ready when you are";
}

export function StatusPill({
  connectionStatus,
  serverState,
  sessionId,
  endReason,
  refused = false,
}: StatusPillProps) {
  const live = connectionStatus === "connected";
  return (
    <section aria-label="Call status" className="flex flex-col items-center gap-3 text-center">
      <p
        role="status"
        data-testid="status-headline"
        className="text-2xl font-semibold tracking-tight text-text"
      >
        {refused && connectionStatus === "disconnected"
          ? "Call not started"
          : statusHeadline(connectionStatus, serverState)}
      </p>

      <div className="flex flex-wrap items-center justify-center gap-2 font-mono text-xs">
        <span
          data-testid="connection-status"
          data-status={connectionStatus}
          className="inline-flex items-center gap-2 rounded-pill border border-line px-3 py-1 text-muted"
        >
          <span
            aria-hidden="true"
            className={`size-1.5 rounded-pill ${live ? "bg-accent" : "bg-muted"}`}
          />
          {CONNECTION_LABELS[connectionStatus]}
        </span>
        <span
          data-testid="server-state"
          data-state={serverState}
          className={`rounded-pill border px-3 py-1 ${
            live && serverState !== "IDLE" && serverState !== "ENDED"
              ? "border-accent text-accent"
              : "border-line text-muted"
          }`}
        >
          {serverState}
        </span>
      </div>

      {(sessionId || endReason) && (
        <p className="flex flex-wrap justify-center gap-x-4 gap-y-1 font-mono text-xs text-muted">
          {sessionId && (
            <span>
              Session <span data-testid="session-id">{sessionId}</span>
            </span>
          )}
          {endReason && (
            <span>
              End reason <span data-testid="end-reason">{endReason}</span>
            </span>
          )}
        </p>
      )}
    </section>
  );
}
