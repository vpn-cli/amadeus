import type { ActiveToolStatus, CaptionItem } from "../call/controller.js";

export interface CaptionsProps {
  readonly captions: readonly CaptionItem[];
  readonly activeTool: ActiveToolStatus | null;
}

export function Captions({ captions, activeTool }: CaptionsProps) {
  return (
    <section aria-labelledby="captions-heading" className="w-full rounded-lg border border-line bg-surface p-5 shadow-raised">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 id="captions-heading" className="font-mono text-xs text-muted">Live captions</h2>
        {activeTool && (
          <span
            data-testid="tool-status-badge"
            className="rounded-pill border border-accent px-2.5 py-0.5 font-mono text-xs text-accent"
          >
            Tool: {activeTool.name} ({activeTool.phase})
          </span>
        )}
      </div>

      <div
        aria-live="polite"
        data-testid="captions-region"
        data-lenis-prevent
        className="max-h-72 space-y-3 overflow-y-auto text-base"
      >
        {captions.length === 0 ? (
          <p className="text-sm text-muted">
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
                  className="text-muted italic"
                >
                  <span className="mr-2 font-mono text-xs not-italic text-muted">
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
                  className="text-text"
                >
                  <span className="mr-2 font-mono text-xs text-muted">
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
                className="text-text"
              >
                <span className="mr-2 font-mono text-xs text-accent">
                  Agent
                </span>
                {item.interrupted && (
                  <span
                    data-testid="caption-agent-interrupted"
                    className="mr-2 rounded-pill border border-line px-2 py-0.5 font-mono text-xs text-muted"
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
