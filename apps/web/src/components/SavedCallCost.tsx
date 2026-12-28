import type { CallCostState } from "../call/controller.js";
import { CallCost } from "./CallCost.js";
import { panel } from "./ui.js";

export interface SavedCallCostProps {
  readonly state: CallCostState;
}

/**
 * The cost of the saved call on the call screen, in its own panel below the saved transcript.
 * CallCost makes each amount and each unknown text; this file has no format rule.
 * The state idle (no result yet) shows nothing. The state none (no cost to show) shows one quiet line.
 * CallCost is the labelled region, so the panel is a plain div with no second heading.
 * Design pass: frontend-design (2026-12-28)
 * The panel is the shared panel of ui.ts, and the quiet line has the classes of the inspector (InspectorPage.tsx).
 */
export function SavedCallCost({ state }: SavedCallCostProps) {
  if (state.kind === "idle") {
    return null;
  }
  return (
    <div data-testid="saved-call-cost" data-cost-state={state.kind} className={`${panel} w-full p-5`}>
      {state.kind === "ready" ? (
        <CallCost cost={state.cost} />
      ) : (
        <p
          data-testid="saved-call-cost-none"
          className="rounded-md border border-line px-4 py-2 text-xs text-muted"
        >
          No cost is available for this call
        </p>
      )}
    </div>
  );
}
