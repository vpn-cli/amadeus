import type { ActiveToolStatus, CaptionItem } from "../call/controller.js";

export interface CaptionsProps {
  readonly captions: readonly CaptionItem[];
  readonly activeTool: ActiveToolStatus | null;
}

export function Captions({ captions, activeTool }: CaptionsProps) {
  return (
    <section className="rounded border border-slate-300 bg-white p-4">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-slate-800">Live Captions</h2>
        {activeTool && (
          <span
            data-testid="tool-status-badge"
            className="rounded bg-amber-50 px-2 py-0.5 font-mono text-xs text-amber-800"
          >
            Tool: {activeTool.name} ({activeTool.phase})
          </span>
        )}
      </div>

      <div
        aria-live="polite"
        data-testid="captions-region"
        className="max-h-64 space-y-2 overflow-y-auto text-sm"
      >
        {captions.length === 0 ? (
          <p className="text-xs text-slate-400">
            Captions will appear here during the call.
          </p>
        ) : (
          captions.map((item) => {
            if (item.kind === "user_partial") {
              return (
                <div
                  key={item.id}
                  data-testid="caption-user-partial"
                  data-turn-id={item.turnId}
                  className="text-slate-400 italic"
                >
                  <span className="mr-2 font-mono text-xs uppercase not-italic text-slate-400">
                    You
                  </span>
                  <span>{item.text}</span>
                </div>
              );
            }
            if (item.kind === "user_final") {
              return (
                <div
                  key={item.id}
                  data-testid="caption-user-final"
                  data-turn-id={item.turnId}
                  className="font-medium text-slate-900"
                >
                  <span className="mr-2 font-mono text-xs uppercase text-slate-500">
                    You
                  </span>
                  <span>{item.text}</span>
                </div>
              );
            }
            return (
              <div
                key={item.id}
                data-testid="caption-agent-text"
                data-turn-id={item.turnId}
                className="text-slate-800"
              >
                <span className="mr-2 font-mono text-xs uppercase text-sky-700">
                  Agent
                </span>
                {item.interrupted && (
                  <span
                    data-testid="caption-agent-interrupted"
                    className="mr-2 rounded bg-amber-100 px-1.5 py-0.5 font-mono text-[10px] text-amber-900"
                  >
                    interrupted
                  </span>
                )}
                <span>{item.text}</span>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
