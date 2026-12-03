import type { EndReason, SessionState } from "@amadeus/protocol";
import type { ConnectionStatus } from "../call/useVoiceCall.js";

export interface StatusPillProps {
  readonly connectionStatus: ConnectionStatus;
  readonly serverState: SessionState;
  readonly sessionId: string | null;
  readonly endReason: EndReason | null;
}

const CONNECTION_LABELS: Record<ConnectionStatus, string> = {
  idle: "Idle",
  requesting_mic: "Requesting Mic",
  connecting: "Connecting",
  connected: "Connected",
  disconnected: "Disconnected",
};

const STATE_CLASSES: Record<SessionState, string> = {
  IDLE: "bg-slate-100 text-slate-900",
  LISTENING: "bg-emerald-100 text-emerald-900",
  THINKING: "bg-amber-100 text-amber-900",
  SPEAKING: "bg-sky-100 text-sky-900",
  ENDED: "bg-slate-200 text-slate-700",
};

export function StatusPill({
  connectionStatus,
  serverState,
  sessionId,
  endReason,
}: StatusPillProps) {
  return (
    <section className="flex flex-wrap items-center gap-3 rounded border border-slate-300 bg-white p-4 text-sm">
      <div className="flex items-center gap-2">
        <span className="text-slate-500">Connection:</span>
        <span
          data-testid="connection-status"
          data-status={connectionStatus}
          className="rounded bg-slate-100 px-2.5 py-0.5 font-mono font-medium text-slate-900"
        >
          {CONNECTION_LABELS[connectionStatus]}
        </span>
      </div>

      <div className="flex items-center gap-2">
        <span className="text-slate-500">Server state:</span>
        <span
          data-testid="server-state"
          data-state={serverState}
          className={`rounded px-2.5 py-0.5 font-mono font-medium ${STATE_CLASSES[serverState]}`}
        >
          {serverState}
        </span>
      </div>

      {sessionId && (
        <div className="flex items-center gap-2">
          <span className="text-slate-500">Session:</span>
          <span data-testid="session-id" className="font-mono text-xs text-slate-700">
            {sessionId}
          </span>
        </div>
      )}

      {endReason && (
        <div className="flex items-center gap-2">
          <span className="text-slate-500">End reason:</span>
          <span data-testid="end-reason" className="font-mono text-xs text-slate-700">
            {endReason}
          </span>
        </div>
      )}
    </section>
  );
}
