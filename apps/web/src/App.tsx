import type { SessionMode } from "@amadeus/protocol";
import { useVoiceCall } from "./call/useVoiceCall.js";
import { CallControls } from "./components/CallControls.js";
import { Captions } from "./components/Captions.js";
import { StatusPill } from "./components/StatusPill.js";
import { TelemetryPanel } from "./components/TelemetryPanel.js";

export interface AppProps {
  readonly mode?: SessionMode;
  readonly echoMode?: boolean;
}

export function App({ mode, echoMode }: AppProps) {
  const call = useVoiceCall({
    ...(mode !== undefined ? { mode } : {}),
    ...(echoMode !== undefined ? { echoMode } : {}),
  });

  return (
    <main className="min-h-screen bg-slate-50 p-6 text-slate-900">
      <div className="mx-auto max-w-3xl space-y-4">
        <header className="flex items-center justify-between">
          <h1 className="text-lg font-semibold">
            Amadeus Voice Client ({call.echoMode ? "Echo" : "Agent"})
          </h1>
        </header>

        <StatusPill
          connectionStatus={call.connectionStatus}
          serverState={call.serverState}
          sessionId={call.sessionId}
          endReason={call.endReason}
        />

        <CallControls
          mode={call.mode}
          echoMode={call.echoMode}
          connectionStatus={call.connectionStatus}
          outputMuted={call.outputMuted}
          errorMessage={call.errorMessage}
          onStartCall={() => void call.startCall()}
          onEndCall={call.endCall}
          onToggleMute={call.toggleMute}
          onToggleMode={() =>
            call.setMode(call.mode === "agent" ? "echo" : "agent")
          }
        />

        {!call.echoMode && (
          <Captions captions={call.captions} activeTool={call.activeTool} />
        )}

        <TelemetryPanel telemetry={call.telemetry} />
      </div>
    </main>
  );
}
