import type { CallTelemetry, TurnLatencyEntry } from "../call/useVoiceCall.js";

export interface TelemetryPanelProps {
  readonly telemetry: CallTelemetry;
  readonly turnLatencies?: readonly TurnLatencyEntry[];
}

function formatNumber(value: number | null, suffix = "", digits = 0): string {
  if (value === null || !Number.isFinite(value)) {
    return "n/a";
  }
  const formatted = digits > 0 ? value.toFixed(digits) : String(Math.round(value));
  return suffix ? `${formatted} ${suffix}` : formatted;
}

export function TelemetryPanel({
  telemetry,
  turnLatencies = [],
}: TelemetryPanelProps) {
  const driftRange =
    telemetry.minDriftFrames !== null && telemetry.maxDriftFrames !== null
      ? `${telemetry.minDriftFrames} / ${telemetry.maxDriftFrames}`
      : "n/a";

  return (
    <section className="space-y-5">
      <div>
        <h2 className="mb-3 font-mono text-xs text-muted">Dev Telemetry</h2>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-xs sm:grid-cols-3">
          <div>
            <dt className="text-muted">Capture rate / ch</dt>
            <dd data-testid="capture-meta" className="font-mono text-text tabular-nums">
              {telemetry.captureSampleRate ?? "n/a"} Hz / {telemetry.inputChannels ?? "n/a"} ch
            </dd>
          </div>

          <div>
            <dt className="text-muted">Frames sent (640 B)</dt>
            <dd data-testid="frames-sent" className="font-mono text-text tabular-nums">
              {telemetry.framesSent}
            </dd>
          </div>

          <div>
            <dt className="text-muted">Capture seq gaps</dt>
            <dd data-testid="capture-seq-gaps" className="font-mono text-text tabular-nums">
              {telemetry.captureSeqGaps}
            </dd>
          </div>

          <div>
            <dt className="text-muted">Pre-ready dropped</dt>
            <dd data-testid="pre-ready-dropped" className="font-mono text-text tabular-nums">
              {telemetry.preReadyDropped}
            </dd>
          </div>

          <div>
            <dt className="text-muted">Start delay</dt>
            <dd data-testid="start-delay-ms" className="font-mono text-text tabular-nums">
              {formatNumber(telemetry.startDelayMs, "ms", 1)}
            </dd>
          </div>

          <div>
            <dt className="text-muted">Clock drift (cur / min / max)</dt>
            <dd data-testid="drift-frames" className="font-mono text-text tabular-nums">
              {telemetry.driftFrames ?? "n/a"} frames ({driftRange})
            </dd>
          </div>

          <div>
            <dt className="text-muted">Playback frames</dt>
            <dd data-testid="playback-frames" className="font-mono text-text tabular-nums">
              {telemetry.playbackFramesReceived}
            </dd>
          </div>

          <div>
            <dt className="text-muted">Playback seq gaps / dup</dt>
            <dd data-testid="playback-seq-gaps" className="font-mono text-text tabular-nums">
              {telemetry.playbackSeqGaps} / {telemetry.playbackDuplicates}
            </dd>
          </div>

          <div>
            <dt className="text-muted">Playback turn / played</dt>
            <dd data-testid="playback-played-ms" className="font-mono text-text tabular-nums">
              turn {telemetry.playbackTurnId ?? "n/a"} / {telemetry.playbackPlayedMs.toFixed(1)} ms
            </dd>
          </div>

          <div>
            <dt className="text-muted">Playback buffered</dt>
            <dd data-testid="playback-buffered-ms" className="font-mono text-text tabular-nums">
              {telemetry.playbackBufferedMs.toFixed(1)} ms
            </dd>
          </div>

          <div>
            <dt className="text-muted">Underruns / overflows</dt>
            <dd data-testid="playback-underruns-overflows" className="font-mono text-text tabular-nums">
              {telemetry.playbackUnderruns} / {telemetry.playbackOverflows}
            </dd>
          </div>

          <div>
            <dt className="text-muted">200 ms RMS (cur / max)</dt>
            <dd data-testid="playback-rms-db" className="font-mono text-text tabular-nums">
              {formatNumber(telemetry.playbackWindowRmsDb, "dBFS", 1)} /{" "}
              {formatNumber(telemetry.playbackMaxWindowRmsDb, "dBFS", 1)}
            </dd>
          </div>

          <div>
            <dt className="text-muted">WS bufferedAmount (cur / max)</dt>
            <dd data-testid="ws-buffered-amount" className="font-mono text-text tabular-nums">
              {telemetry.wsBufferedAmount} B / {telemetry.maxWsBufferedAmount} B
            </dd>
          </div>

          <div>
            <dt className="text-muted">WS RTT</dt>
            <dd data-testid="ws-rtt" className="font-mono text-text tabular-nums">
              n/a (no protocol ping)
            </dd>
          </div>

          <div>
            <dt className="text-muted">Barge-in / detect-to-stop</dt>
            <dd data-testid="bargein-telemetry" className="font-mono text-text tabular-nums">
              {telemetry.bargeInCount} / {formatNumber(telemetry.lastDetectToStopMs, "ms", 1)}
            </dd>
          </div>

          <div>
            <dt className="text-muted">Playback VAD triggers / misfires</dt>
            <dd data-testid="vad-playback-telemetry" className="font-mono text-text tabular-nums">
              {telemetry.clientVadTriggersDuringPlayback} / {telemetry.clientVadMisfiresDuringPlayback}
            </dd>
          </div>

          <div>
            <dt className="text-muted">Agent echoes / last echo delay</dt>
            <dd data-testid="echo-telemetry" className="font-mono text-text tabular-nums">
              {telemetry.echoOnsetCount} / {formatNumber(telemetry.lastEchoDelayMs, "ms", 0)}
            </dd>
          </div>

          <div>
            <dt className="text-muted">Output device type</dt>
            <dd data-testid="output-device-telemetry" className="font-mono text-text tabular-nums">
              {telemetry.outputDeviceType ?? "n/a"}
            </dd>
          </div>
        </dl>
      </div>

      {turnLatencies.length > 0 && (
        <div>
          <h3 className="mb-2 font-mono text-xs text-muted">
            Per-Turn Client Latency
          </h3>
          <div className="overflow-x-auto">
            <table
              data-testid="client-latency-table"
              className="w-full border-collapse text-left font-mono text-xs"
            >
              <thead>
                <tr className="border-b border-line text-muted">
                  <th className="px-2 py-1">turn</th>
                  <th className="px-2 py-1">t0_seq</th>
                  <th className="px-2 py-1">total_client_ms</th>
                  <th className="px-2 py-1">source</th>
                  <th className="px-2 py-1">total_ms (srv)</th>
                  <th className="px-2 py-1">outcome</th>
                </tr>
              </thead>
              <tbody>
                {turnLatencies.map((item) => (
                  <tr
                    key={item.turnId}
                    data-testid="client-latency-row"
                    className="border-b border-line text-text"
                  >
                    <td className="px-2 py-1">{item.turnId}</td>
                    <td className="px-2 py-1">{item.t0Seq ?? "n/a"}</td>
                    <td className="px-2 py-1">
                      {formatNumber(item.totalClientMs, "ms", 1)}
                    </td>
                    <td className="px-2 py-1">{item.clientLatencySource ?? "n/a"}</td>
                    <td className="px-2 py-1">
                      {formatNumber(item.totalServerMs, "ms", 1)}
                    </td>
                    <td className="px-2 py-1">{item.outcome}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}
