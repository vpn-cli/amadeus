import type { CallTelemetry } from "../call/useVoiceCall.js";

export interface TelemetryPanelProps {
  readonly telemetry: CallTelemetry;
}

function formatNumber(value: number | null, suffix = "", digits = 0): string {
  if (value === null || !Number.isFinite(value)) {
    return "n/a";
  }
  const formatted = digits > 0 ? value.toFixed(digits) : String(Math.round(value));
  return suffix ? `${formatted} ${suffix}` : formatted;
}

export function TelemetryPanel({ telemetry }: TelemetryPanelProps) {
  const driftRange =
    telemetry.minDriftFrames !== null && telemetry.maxDriftFrames !== null
      ? `${telemetry.minDriftFrames} / ${telemetry.maxDriftFrames}`
      : "n/a";

  return (
    <section className="rounded border border-slate-300 bg-white p-4">
      <h2 className="mb-3 text-sm font-semibold text-slate-800">Dev Telemetry</h2>
      <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-xs sm:grid-cols-3">
        <div>
          <dt className="text-slate-500">Capture rate / ch</dt>
          <dd data-testid="capture-meta" className="font-mono text-slate-900">
            {telemetry.captureSampleRate ?? "n/a"} Hz / {telemetry.inputChannels ?? "n/a"} ch
          </dd>
        </div>

        <div>
          <dt className="text-slate-500">Frames sent (640 B)</dt>
          <dd data-testid="frames-sent" className="font-mono text-slate-900">
            {telemetry.framesSent}
          </dd>
        </div>

        <div>
          <dt className="text-slate-500">Capture seq gaps</dt>
          <dd data-testid="capture-seq-gaps" className="font-mono text-slate-900">
            {telemetry.captureSeqGaps}
          </dd>
        </div>

        <div>
          <dt className="text-slate-500">Pre-ready dropped</dt>
          <dd data-testid="pre-ready-dropped" className="font-mono text-slate-900">
            {telemetry.preReadyDropped}
          </dd>
        </div>

        <div>
          <dt className="text-slate-500">Start delay</dt>
          <dd data-testid="start-delay-ms" className="font-mono text-slate-900">
            {formatNumber(telemetry.startDelayMs, "ms", 1)}
          </dd>
        </div>

        <div>
          <dt className="text-slate-500">Clock drift (cur / min / max)</dt>
          <dd data-testid="drift-frames" className="font-mono text-slate-900">
            {telemetry.driftFrames ?? "n/a"} frames ({driftRange})
          </dd>
        </div>

        <div>
          <dt className="text-slate-500">Playback frames</dt>
          <dd data-testid="playback-frames" className="font-mono text-slate-900">
            {telemetry.playbackFramesReceived}
          </dd>
        </div>

        <div>
          <dt className="text-slate-500">Playback seq gaps / dup</dt>
          <dd data-testid="playback-seq-gaps" className="font-mono text-slate-900">
            {telemetry.playbackSeqGaps} / {telemetry.playbackDuplicates}
          </dd>
        </div>

        <div>
          <dt className="text-slate-500">Playback turn / played</dt>
          <dd data-testid="playback-played-ms" className="font-mono text-slate-900">
            turn {telemetry.playbackTurnId ?? "n/a"} / {telemetry.playbackPlayedMs.toFixed(1)} ms
          </dd>
        </div>

        <div>
          <dt className="text-slate-500">Playback buffered</dt>
          <dd data-testid="playback-buffered-ms" className="font-mono text-slate-900">
            {telemetry.playbackBufferedMs.toFixed(1)} ms
          </dd>
        </div>

        <div>
          <dt className="text-slate-500">Underruns / overflows</dt>
          <dd data-testid="playback-underruns-overflows" className="font-mono text-slate-900">
            {telemetry.playbackUnderruns} / {telemetry.playbackOverflows}
          </dd>
        </div>

        <div>
          <dt className="text-slate-500">200 ms RMS (cur / max)</dt>
          <dd data-testid="playback-rms-db" className="font-mono text-slate-900">
            {formatNumber(telemetry.playbackWindowRmsDb, "dBFS", 1)} /{" "}
            {formatNumber(telemetry.playbackMaxWindowRmsDb, "dBFS", 1)}
          </dd>
        </div>

        <div>
          <dt className="text-slate-500">WS bufferedAmount (cur / max)</dt>
          <dd data-testid="ws-buffered-amount" className="font-mono text-slate-900">
            {telemetry.wsBufferedAmount} B / {telemetry.maxWsBufferedAmount} B
          </dd>
        </div>

        <div>
          <dt className="text-slate-500">WS RTT</dt>
          <dd data-testid="ws-rtt" className="font-mono text-slate-900">
            n/a (no protocol ping)
          </dd>
        </div>
      </dl>
    </section>
  );
}
