import { describeCallCost, type CallCostBody } from "./call-cost.js";

export interface CallCostProps {
  readonly cost: CallCostBody;
}

// The row layout of CallSummary.tsx: the label sits beside the value on wide screens and above it on narrow screens.
const ROW = "flex flex-col gap-1 py-3 sm:flex-row sm:gap-4";
const LABEL = "shrink-0 text-xs text-muted sm:w-32 sm:pt-0.5";
const AMOUNT_KNOWN = "min-w-0 font-mono text-sm text-text tabular-nums";
const AMOUNT_UNKNOWN = "min-w-0 text-sm text-muted";

const HEAD_CELL = "px-3 py-2 align-baseline font-normal first:pl-4 last:pr-4";
// On narrow screens a row is a stack: the stage beside the name, then the usage and the cost below the name.
// Thus the cost is in view with no sideways scroll. On wide screens the row is a table row.
const LINE = "flex flex-wrap items-baseline gap-y-1 py-3 sm:table-row sm:py-0";
const CELL = "align-baseline sm:px-3 sm:py-2 sm:first:pl-4 sm:last:pr-4";
const STACKED_CELL = `${CELL} w-full pr-4 pl-14 sm:w-auto`;

/**
 * Shows the cost of a saved call: the total, the cost for each minute and one row for each usage line.
 * The adapter and model names come from stored data: each value is a React text child only.
 * An unknown price shows in plain words and in the muted text colour.
 * Design pass: impeccable (2026-12-28)
 * The panel follows CallSummary.tsx and the tokens of docs/design-system.md.
 */
export function CallCost({ cost }: CallCostProps) {
  const view = describeCallCost(cost);

  return (
    <section
      data-testid="call-cost"
      data-total-known={view.totalKnown ? "true" : "false"}
      aria-labelledby="call-cost-heading"
      className="wrap-break-word"
    >
      <h3 id="call-cost-heading" className="mb-2 font-mono text-xs text-muted">
        Call cost
      </h3>
      <dl className="divide-y divide-line rounded-md border border-line bg-raised px-4">
        <div className={ROW}>
          <dt className={LABEL}>Total cost</dt>
          <dd data-testid="call-cost-total" className={view.totalKnown ? AMOUNT_KNOWN : AMOUNT_UNKNOWN}>
            {view.total}
          </dd>
        </div>
        <div className={ROW}>
          <dt className={LABEL}>Cost for each minute</dt>
          <dd
            data-testid="call-cost-per-minute"
            className={view.totalKnown && cost.usd_per_minute !== null ? AMOUNT_KNOWN : AMOUNT_UNKNOWN}
          >
            {view.perMinute}
          </dd>
        </div>
      </dl>
      {view.lines.length === 0 ? (
        <p data-testid="call-cost-empty" className="mt-3 rounded-md border border-line px-4 py-2 text-xs text-muted">
          No usage is stored for this call
        </p>
      ) : (
        <div className="mt-3 overflow-x-auto rounded-md border border-line">
          <table data-testid="call-cost-lines" className="w-full border-collapse text-sm">
            <caption className="sr-only">Cost of each stage of the call</caption>
            <thead className="sr-only sm:not-sr-only">
              <tr className="border-b border-line bg-raised text-xs text-muted">
                <th scope="col" className={`${HEAD_CELL} text-left`}>
                  Stage
                </th>
                <th scope="col" className={`${HEAD_CELL} text-left`}>
                  Adapter
                </th>
                <th scope="col" className={`${HEAD_CELL} text-left`}>
                  Usage
                </th>
                <th scope="col" className={`${HEAD_CELL} text-right`}>
                  Cost
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {view.lines.map((line, idx) => (
                <tr
                  key={`${line.stage}-${idx}`}
                  data-testid="call-cost-line"
                  data-stage={line.stage.toLowerCase()}
                  data-known={line.known ? "true" : "false"}
                  className={LINE}
                >
                  <th
                    scope="row"
                    data-testid="call-cost-line-stage"
                    className={`${CELL} w-14 pl-4 text-left font-mono text-xs font-normal whitespace-nowrap text-muted sm:w-auto`}
                  >
                    {line.stage}
                  </th>
                  <td data-testid="call-cost-line-name" className={`${CELL} min-w-0 flex-1 pr-4 font-mono text-xs text-text`}>
                    {line.name}
                  </td>
                  <td data-testid="call-cost-line-quantity" className={`${STACKED_CELL} text-muted tabular-nums`}>
                    {line.quantity}
                  </td>
                  <td
                    data-testid="call-cost-line-cost"
                    className={`${STACKED_CELL} sm:text-right ${line.known ? "font-mono whitespace-nowrap text-text tabular-nums" : "text-muted"}`}
                  >
                    {line.cost}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
