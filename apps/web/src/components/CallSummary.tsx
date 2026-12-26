import type { GetSessionResponse } from "@amadeus/protocol";

/** The stored summary of one call, as GET /sessions/:id gives it (not null). */
export type SessionSummary = NonNullable<GetSessionResponse["summary"]>;

export interface CallSummaryProps {
  readonly summary: SessionSummary | null | undefined;
}

type SummaryReason = NonNullable<SessionSummary["reason"]>;

const REASON_TEXT: Readonly<Record<SummaryReason, string>> = {
  invalid_reply: "the model reply was not valid",
  llm_error: "the model gave an error",
  timeout: "the model did not reply in time",
  shutdown: "the server stopped before the reply",
  no_user_turn: "the call had no user turn",
};

/** The one line that a failed or skipped summary shows, in sentence case. */
export function summaryStatusLine(status: "failed" | "skipped", reason: SessionSummary["reason"]): string {
  if (reason === null) {
    return `Summary ${status}.`;
  }
  return `Summary ${status}: ${REASON_TEXT[reason]}.`;
}

function hasText(value: string | null): value is string {
  return value !== null && value.trim() !== "";
}

// Shared row layout: the label sits beside the value on wide screens and above it on narrow screens.
const ROW = "flex flex-col gap-1 py-3 sm:flex-row sm:gap-4";
const LABEL = "shrink-0 text-xs text-muted sm:w-24 sm:pt-0.5";
const VALUE = "min-w-0 text-sm text-text";

/**
 * Shows the stored summary of a call in the saved transcript view.
 * The summary text comes from an LLM and is not trusted: each value is a React text child only.
 * A failed or skipped summary shows one status line and no field.
 * Design pass: impeccable.
 * The panel follows the tokens and the neighbour panels of docs/design-system.md.
 */
export function CallSummary({ summary }: CallSummaryProps) {
  if (summary === null || summary === undefined) {
    return null;
  }

  if (summary.status !== "ok") {
    return (
      <section
        data-testid="call-summary"
        data-status={summary.status}
        aria-label="Call summary"
        className="wrap-break-word"
      >
        <p
          data-testid="call-summary-status-line"
          data-reason={summary.reason ?? "none"}
          className="rounded-md border border-line px-3 py-2 text-xs text-muted"
        >
          {summaryStatusLine(summary.status, summary.reason)}
        </p>
      </section>
    );
  }

  const intent = hasText(summary.intent) ? summary.intent : null;
  const orders = summary.orders !== null && summary.orders.length > 0 ? summary.orders : null;
  const result = hasText(summary.result) ? summary.result : null;
  const followUp = hasText(summary.follow_up) ? summary.follow_up : null;

  if (intent === null && orders === null && result === null && followUp === null) {
    return null;
  }

  return (
    <section
      data-testid="call-summary"
      data-status="ok"
      aria-labelledby="call-summary-heading"
      className="wrap-break-word"
    >
      <h3 id="call-summary-heading" className="mb-2 font-mono text-xs text-muted">
        Call summary
      </h3>
      <dl
        data-testid="call-summary-fields"
        className="divide-y divide-line rounded-md border border-line bg-raised px-4"
      >
        {intent !== null && (
          <div data-testid="call-summary-row" data-field="intent" className={ROW}>
            <dt className={LABEL}>Intent</dt>
            <dd data-testid="call-summary-intent" className={VALUE}>
              {intent}
            </dd>
          </div>
        )}
        {orders !== null && (
          <div data-testid="call-summary-row" data-field="orders" className={ROW}>
            <dt className={LABEL}>Orders</dt>
            <dd className={VALUE}>
              <ul data-testid="call-summary-orders" className="space-y-1">
                {orders.map((order, idx) => (
                  <li
                    key={`${order.order_id}-${idx}`}
                    data-testid="call-summary-order"
                    className="flex flex-wrap items-baseline gap-x-3"
                  >
                    <span data-testid="call-summary-order-id" className="font-mono text-text tabular-nums">
                      {order.order_id}
                    </span>
                    <span data-testid="call-summary-order-status" className="text-muted">
                      {order.status ?? "No status"}
                    </span>
                  </li>
                ))}
              </ul>
            </dd>
          </div>
        )}
        {result !== null && (
          <div data-testid="call-summary-row" data-field="result" className={ROW}>
            <dt className={LABEL}>Result</dt>
            <dd data-testid="call-summary-result" className={VALUE}>
              {result}
            </dd>
          </div>
        )}
        {followUp !== null && (
          <div data-testid="call-summary-row" data-field="follow_up" className={ROW}>
            <dt className={LABEL}>Follow-up</dt>
            <dd data-testid="call-summary-follow-up" className={VALUE}>
              {followUp}
            </dd>
          </div>
        )}
      </dl>
    </section>
  );
}
