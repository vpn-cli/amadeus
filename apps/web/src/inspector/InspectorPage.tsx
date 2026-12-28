import { useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";
import type { GetSessionResponse } from "@amadeus/protocol";
import { CallCost } from "../components/CallCost.js";
import { CallSummary } from "../components/CallSummary.js";
import { buttonQuiet, buttonSecondary, eyebrow, panel } from "../components/ui.js";
import type { SessionDataFetcher } from "../call/session-data.js";
import { buildTurnReplay } from "./call-record.js";
import { buildInspectorCall, type StoredCallError } from "./call-turns.js";
import { CallReplay } from "./CallReplay.js";
import { formatClock, formatIsoTime } from "./format.js";
import { playTurnTimeline, seekAndPlay } from "./replay-control.js";
import { TurnCard } from "./TurnCard.js";
import { buildTurnTimeline, type TurnTimeline } from "./turn-timeline.js";
import {
  useInspectorData,
  type InspectorCostState,
  type InspectorRecordState,
  type ObjectUrlPort,
} from "./useInspectorData.js";

export interface InspectorPageProps {
  readonly sessionId: string;
  readonly fetcher: SessionDataFetcher;
  readonly onClose: () => void;
  readonly closeLabel: string;
  readonly objectUrls?: ObjectUrlPort;
}

type PageState = "loading" | "malformed_id" | "not_found" | "error" | "loaded";

function ErrorList({ errors, startedAt }: { readonly errors: readonly StoredCallError[]; readonly startedAt: number }) {
  return (
    <ul className="space-y-2">
      {errors.map((error, index) => (
        <li
          key={`${error.at}-${error.code}-${index}`}
          data-testid="inspector-error"
          data-recoverable={error.recoverable ? "true" : "false"}
          className="space-y-1 rounded-md border border-line p-3"
        >
          <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1 font-mono text-xs">
            <span data-testid="error-time" className="text-muted tabular-nums">
              {`+${formatClock(error.at - startedAt)}`}
            </span>
            <span data-testid="error-stage" className="text-error">
              {error.stage}
            </span>
            <span data-testid="error-code" className="text-text">
              {error.code}
            </span>
            <span data-testid="error-recoverable" className="text-muted">
              {error.recoverable ? "recoverable" : "not recoverable"}
            </span>
          </p>
          <p data-testid="error-message" className="text-sm text-text">
            {error.message}
          </p>
        </li>
      ))}
    </ul>
  );
}

function Fact({ label, testId, value }: { readonly label: string; readonly testId: string; readonly value: string }) {
  return (
    <div className="space-y-1">
      <dt className="text-xs text-muted">{label}</dt>
      <dd data-testid={testId} className="font-mono text-sm text-text tabular-nums">
        {value}
      </dd>
    </div>
  );
}

function ReplayError({ record }: { readonly record: InspectorRecordState }) {
  if (record.kind !== "failed") {
    return null;
  }
  return (
    <p data-testid="replay-error" role="status" className="rounded-md border border-line px-4 py-3 text-sm text-muted">
      {`No audio replay. ${record.message}`}
    </p>
  );
}

/** The quiet line of a part that has no value: the form of the status line of CallSummary. */
const QUIET_LINE = "rounded-md border border-line px-4 py-2 text-xs text-muted";

/**
 * The stored summary and the cost of the call. The summary comes from the key summary of
 * GET /sessions/:id. For a null summary, useInspectorData sends that request one more time.
 * The cost comes from the cost state of useInspectorData.
 * A missing part shows one quiet line, and the rest of the page does not wait for the cost.
 */
function SummaryAndCost({
  summary,
  cost,
}: {
  readonly summary: GetSessionResponse["summary"];
  readonly cost: InspectorCostState;
}) {
  return (
    <section
      data-testid="inspector-summary-cost"
      aria-labelledby="inspector-summary-cost-heading"
      className={`${panel} space-y-4 p-5`}
    >
      <h2 id="inspector-summary-cost-heading" className={eyebrow}>
        Summary and cost
      </h2>
      <div className="grid gap-8 lg:grid-cols-2 lg:items-start">
        <div data-testid="inspector-summary" className="min-w-0">
          {summary === null || summary === undefined ? (
            <p data-testid="inspector-summary-none" className={QUIET_LINE}>
              No summary is stored for this call
            </p>
          ) : (
            <CallSummary summary={summary} />
          )}
        </div>
        <div data-testid="inspector-cost" data-cost-state={cost.kind} className="min-w-0">
          {cost.kind === "pending" && (
            <p data-testid="inspector-cost-loading" role="status" className={QUIET_LINE}>
              Loading the cost
            </p>
          )}
          {cost.kind === "ready" && <CallCost cost={cost.cost} />}
          {cost.kind === "none" && (
            <p data-testid="inspector-cost-none" className={QUIET_LINE}>
              The server has no cost for this call
            </p>
          )}
          {cost.kind === "failed" && (
            <p data-testid="inspector-cost-error" className={QUIET_LINE}>
              {`No cost. ${cost.message}`}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}

/**
 * The call inspector: the saved data of one call, turn by turn. It shows the transcript,
 * the tool calls, the errors and the stage times of each turn, and it plays the audio
 * record of the call when the server has one. Each value is text; the page sets no HTML.
 *
 * - Data: useInspectorData (GET /sessions/:id, the cost route and the 3 record routes, through
 *   the fetcher). The fetcher holds the session token, so the token is in no prop and no text of the page.
 * - Layout: the call facts, then the summary and the cost (side by side on wide screens, stacked
 *   on narrow screens), then the players (they stick to the top on wide screens), then the turns
 *   as an ordered list on a rail. A turn shows what was said on the left, and the stage times
 *   and its replay buttons on the right.
 * - Only the tokens of src/styles/tokens.css and the class names of components/ui.ts.
 *   No motion: the stage times use WaterfallTable with reducedMotion true.
 *
 * Design pass: frontend-design (2026-12-26)
 * Design pass: frontend-design (2026-12-28), the summary and the cost
 */
export function InspectorPage({ sessionId, fetcher, onClose, closeLabel, objectUrls }: InspectorPageProps) {
  const { session, record, cost, reload } = useInspectorData(sessionId, fetcher, objectUrls);
  const micRef = useRef<HTMLAudioElement>(null);
  const agentRef = useRef<HTMLAudioElement>(null);

  const call = useMemo(() => (session.kind === "loaded" ? buildInspectorCall(session.data) : null), [session]);

  /** Clears the pending agent start and stop of the last one-time-line replay. */
  const cancelTimelineRef = useRef<(() => void) | null>(null);
  const cancelTimeline = useCallback(() => {
    const cancel = cancelTimelineRef.current;
    cancelTimelineRef.current = null;
    if (cancel !== null) {
      cancel();
    }
  }, []);
  useEffect(() => cancelTimeline, [cancelTimeline]);

  const play = useCallback(
    (file: "mic" | "agent", startMs: number) => {
      cancelTimeline();
      const mic = micRef.current;
      const agent = agentRef.current;
      const target = file === "mic" ? mic : agent;
      if (target === null) {
        return;
      }
      seekAndPlay(target, file === "mic" ? agent : mic, startMs);
    },
    [cancelTimeline],
  );

  const playTimeline = useCallback(
    (timeline: TurnTimeline) => {
      cancelTimeline();
      const mic = micRef.current;
      const agent = agentRef.current;
      if (mic === null || agent === null) {
        return;
      }
      cancelTimelineRef.current = playTurnTimeline(mic, agent, timeline);
    },
    [cancelTimeline],
  );

  const state: PageState = session.kind;
  let body: ReactNode;

  if (session.kind === "loading") {
    body = (
      <p data-testid="inspector-loading" role="status" className="text-sm text-muted">
        Loading the call
      </p>
    );
  } else if (session.kind === "malformed_id") {
    body = (
      <div data-testid="inspector-malformed-id" className={`${panel} max-w-prose space-y-2 p-5`}>
        <p className="text-base text-text">This is not a valid session ID</p>
        <p className="text-sm text-muted">
          A session ID has 32 hex digits in 5 groups. Open the inspector from the call screen after a call.
        </p>
      </div>
    );
  } else if (session.kind === "not_found") {
    body = (
      <div data-testid="inspector-not-found" className={`${panel} max-w-prose space-y-2 p-5`}>
        <p className="text-base text-text">No saved call has this session ID</p>
        <p className="text-sm text-muted">
          The server keeps calls in its own database. A call from a different server is not there.
        </p>
      </div>
    );
  } else if (session.kind === "error") {
    body = (
      <div className={`${panel} max-w-prose space-y-4 p-5`}>
        <p data-testid="inspector-load-error" role="alert" className="text-base text-error">
          {session.message}
        </p>
        <button type="button" data-testid="inspector-retry-btn" onClick={reload} className={buttonSecondary}>
          Try again
        </button>
      </div>
    );
  } else if (call !== null) {
    const info = session.data.session;
    const startedAt = info.started_at;
    const ready = record.kind === "ready" ? record : null;
    body = (
      <div className="space-y-10">
        <section
          data-testid="inspector-call-info"
          aria-labelledby="inspector-call-heading"
          className={`${panel} space-y-4 p-5`}
        >
          <h2 id="inspector-call-heading" className={eyebrow}>
            Call
          </h2>
          <dl className="flex flex-wrap gap-x-10 gap-y-4">
            <Fact label="Started (UTC)" testId="inspector-started" value={formatIsoTime(startedAt)} />
            <Fact
              label="Length"
              testId="inspector-duration"
              value={info.ended_at === null ? "not ended" : formatClock(info.ended_at - startedAt)}
            />
            <Fact label="End reason" testId="inspector-end-reason" value={info.end_reason ?? "not ended"} />
            <Fact label="Time zone" testId="inspector-timezone" value={info.timezone} />
            <Fact label="Turns" testId="inspector-turn-count" value={String(call.turns.length)} />
          </dl>
        </section>

        <SummaryAndCost summary={session.data.summary} cost={cost} />

        {ready !== null && (
          <CallReplay
            manifest={ready.manifest}
            micUrl={ready.micUrl}
            agentUrl={ready.agentUrl}
            micRef={micRef}
            agentRef={agentRef}
          />
        )}
        <ReplayError record={record} />

        {call.callErrors.length > 0 && (
          <section data-testid="inspector-call-errors" aria-labelledby="inspector-call-errors-heading" className="space-y-4">
            <h2 id="inspector-call-errors-heading" className={eyebrow}>
              Errors with no turn
            </h2>
            <ErrorList errors={call.callErrors} startedAt={startedAt} />
          </section>
        )}

        <section aria-labelledby="inspector-turns-heading" className="space-y-4">
          <h2 id="inspector-turns-heading" className={eyebrow}>
            Turns
          </h2>
          {call.turns.length === 0 ? (
            <p data-testid="inspector-empty" className="text-sm text-muted">
              No turns recorded
            </p>
          ) : (
            <ol className="space-y-12">
              {call.turns.map((turn) => (
                <li key={turn.turnId}>
                  <TurnCard
                    turn={turn}
                    replay={ready === null ? null : buildTurnReplay(ready.manifest, turn.turnId)}
                    canPlayMic={ready !== null && ready.micUrl !== null}
                    canPlayAgent={ready !== null && ready.agentUrl !== null}
                    onPlay={play}
                    timeline={ready === null ? null : buildTurnTimeline(ready.manifest, turn.turnId)}
                    onPlayTimeline={playTimeline}
                    errorList={
                      turn.errors.length > 0 ? <ErrorList errors={turn.errors} startedAt={startedAt} /> : null
                    }
                  />
                </li>
              ))}
            </ol>
          )}
        </section>
      </div>
    );
  }

  return (
    <section
      data-testid="inspector-page"
      data-state={state}
      aria-labelledby="inspector-heading"
      className="mx-auto w-full max-w-6xl space-y-8 px-gutter pt-24 pb-16"
    >
      <header className="space-y-3">
        <button type="button" data-testid="inspector-close-btn" onClick={onClose} className={`${buttonQuiet} -ml-3`}>
          {closeLabel}
        </button>
        <h1 id="inspector-heading" className="text-2xl font-semibold tracking-tight text-text">
          Call inspector
        </h1>
        <p className="text-xs text-muted">
          Session{" "}
          <span data-testid="inspector-session-id" className="font-mono break-all text-text">
            {sessionId}
          </span>
        </p>
      </header>
      {body}
    </section>
  );
}
