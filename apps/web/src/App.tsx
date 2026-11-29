import { useVoiceCall } from "./call/useVoiceCall.js";
import { CallControls } from "./components/CallControls.js";
import { StatusPill } from "./components/StatusPill.js";
import { TelemetryPanel } from "./components/TelemetryPanel.js";

export interface AppProps {
  readonly echoMode?: boolean;
}

export function App({ echoMode = true }: AppProps) {
  const call = useVoiceCall({ echoMode });

  return (
    <main className="min-h-screen bg-slate-50 p-6 text-slate-900">
      <div className="mx-auto max-w-3xl space-y-4">
        <header>
          <h1 className="text-lg font-semibold">Amadeus Voice Client (Echo)</h1>
        </header>

        <StatusPill
          connectionStatus={call.connectionStatus}
          serverState={call.serverState}
          sessionId={call.sessionId}
          endReason={call.endReason}
        />

        <CallControls
          echoMode={call.echoMode}
          connectionStatus={call.connectionStatus}
          outputMuted={call.outputMuted}
          errorMessage={call.errorMessage}
          onStartCall={() => void call.startCall()}
          onEndCall={call.endCall}
          onToggleMute={call.toggleMute}
        />

        <TelemetryPanel telemetry={call.telemetry} />
      </div>
    </main>
  );
}
