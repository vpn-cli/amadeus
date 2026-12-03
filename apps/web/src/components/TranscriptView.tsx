import type { EndReason, GetSessionResponse } from "@amadeus/protocol";
import type { TranscriptLoadStatus } from "../call/controller.js";

export interface TranscriptViewProps {
  readonly sessionId: string;
  readonly endReason: EndReason;
  readonly status: TranscriptLoadStatus;
  readonly data: GetSessionResponse | null;
  readonly error: string | null;
  readonly onLoadTranscript: () => void;
}

function formatMs(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return "—";
  }
  return `${value.toFixed(1)} ms`;
}

export function TranscriptView({
  sessionId,
  endReason,
  status,
  data,
  error,
  onLoadTranscript,
}: TranscriptViewProps) {
  return (
    <section
      data-testid="transcript-section"
      className="space-y-3 rounded border border-slate-300 bg-white p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5 text-sm">
          <div className="font-semibold text-slate-900">Call Ended ({endReason})</div>
          <div className="text-xs text-slate-600">
            Session ID:{" "}
            <span data-testid="transcript-session-id" className="font-mono text-slate-900">
              {sessionId}
            </span>
          </div>
        </div>

        <button
          type="button"
          data-testid="view-transcript-btn"
          disabled={status === "loading"}
          onClick={onLoadTranscript}
          className="rounded bg-slate-900 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-40"
        >
          {status === "loading" ? "Loading..." : "View transcript"}
        </button>
      </div>

      {error && (
        <div
          role="alert"
          data-testid="transcript-error"
          className="rounded border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-800"
        >
          {error}
        </div>
      )}

      {data && (
        <div className="space-y-4 pt-2">
          <div>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-600">
              Saved Transcript ({data.transcript.length} turns)
            </h3>
            {data.transcript.length === 0 ? (
              <p className="text-xs text-slate-500">No turns recorded.</p>
            ) : (
              <ul
                data-testid="session-transcript"
                className="space-y-2 rounded border border-slate-200 bg-slate-50 p-3 text-sm"
              >
                {data.transcript.map((item, idx) => (
                  <li
                    key={`${item.turn_id}-${item.role}-${idx}`}
                    data-testid="session-transcript-item"
                    className="space-y-0.5"
                  >
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs uppercase text-slate-500">
                        #{item.turn_id} {item.role} ({item.kind})
                      </span>
                      {item.interrupted && (
                        <span className="rounded bg-amber-100 px-1.5 py-0.5 font-mono text-[10px] text-amber-900">
                          interrupted
                        </span>
                      )}
                    </div>
                    <div className="text-slate-900">{item.text}</div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-600">
              Per-Turn Latency Metrics (ms)
            </h3>
            <div className="overflow-x-auto">
              <table
                data-testid="session-metrics-table"
                className="w-full border-collapse text-left font-mono text-xs"
              >
                <thead>
                  <tr className="border-b border-slate-300 text-slate-600">
                    <th className="px-2 py-1">turn</th>
                    <th className="px-2 py-1">vad_end_ms</th>
                    <th className="px-2 py-1">stt_final_ms</th>
                    <th className="px-2 py-1">llm_first_token_ms</th>
                    <th className="px-2 py-1">first_sentence_ms</th>
                    <th className="px-2 py-1">tool_ms</th>
                    <th className="px-2 py-1">ack_audio_ms</th>
                    <th className="px-2 py-1">tts_first_audio_ms</th>
                    <th className="px-2 py-1">total_ms</th>
                    <th className="px-2 py-1">total_client_ms</th>
                    <th className="px-2 py-1">outcome</th>
                  </tr>
                </thead>
                <tbody>
                  {data.metrics.map((m) => (
                    <tr
                      key={m.turn_id}
                      data-testid="session-metrics-row"
                      className="border-b border-slate-200 text-slate-900"
                    >
                      <td className="px-2 py-1">{m.turn_id}</td>
                      <td className="px-2 py-1">{formatMs(m.vad_end_ms)}</td>
                      <td className="px-2 py-1">{formatMs(m.stt_final_ms)}</td>
                      <td className="px-2 py-1">{formatMs(m.llm_first_token_ms)}</td>
                      <td className="px-2 py-1">{formatMs(m.first_sentence_ms)}</td>
                      <td className="px-2 py-1">{formatMs(m.tool_ms)}</td>
                      <td className="px-2 py-1">{formatMs(m.ack_audio_ms)}</td>
                      <td className="px-2 py-1">{formatMs(m.tts_first_audio_ms)}</td>
                      <td className="px-2 py-1">{formatMs(m.total_ms)}</td>
                      <td className="px-2 py-1">{formatMs(m.total_client_ms)}</td>
                      <td className="px-2 py-1">{m.outcome}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
