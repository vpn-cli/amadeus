import type { TurnMetricsEvent } from "@amadeus/protocol";
import { usePrefersReducedMotion } from "../hooks/usePrefersReducedMotion.js";
import {
  buildTurnWaterfall,
  formatMs,
  toPercent,
  type TurnWaterfall,
  type WaterfallBar,
} from "../waterfall/turn-waterfall.js";

export interface LatencyWaterfallProps {
  /** The turn_metrics events in arrival sequence: the last element is the latest turn. */
  readonly turns: readonly TurnMetricsEvent[];
}

interface WaterfallTurnProps {
  readonly event: TurnMetricsEvent;
  readonly reducedMotion: boolean;
}

interface WaterfallRowProps {
  readonly bar: WaterfallBar;
  readonly scaleMs: number;
  readonly reducedMotion: boolean;
}

function WaterfallRow({ bar, scaleMs, reducedMotion }: WaterfallRowProps) {
  const placed = bar.startMs !== null;
  // The total is the sum of the stages, not a stage: it takes a neutral step, so the stages lead.
  const fill = bar.stage === "total" ? "bg-muted" : "bg-accent";
  const shape = placed ? fill : "border border-accent";
  const motion = reducedMotion ? "" : " waterfall-grow";
  return (
    <tr
      data-testid="waterfall-bar"
      data-stage={bar.stage}
      data-kind={bar.kind}
      data-placed={placed ? "true" : "false"}
      className="border-t border-line"
    >
      <th scope="row" className="py-2 pr-3 text-left align-middle font-normal sm:whitespace-nowrap">
        <span data-testid="waterfall-label" className="block text-sm text-text">
          {bar.label}
        </span>
        <span data-testid="waterfall-field" className="block font-mono text-xs text-muted">
          {bar.field}
        </span>
      </th>
      <td
        data-testid="waterfall-start"
        className="hidden py-2 pr-3 text-right align-middle font-mono text-xs whitespace-nowrap text-muted tabular-nums sm:table-cell"
      >
        {bar.startMs === null ? "not in the event" : formatMs(bar.startMs)}
      </td>
      <td
        data-testid="waterfall-value"
        className="py-2 pr-3 text-right align-middle font-mono text-xs whitespace-nowrap text-text tabular-nums"
      >
        {formatMs(bar.valueMs)}
      </td>
      <td className="w-full py-2 align-middle">
        <div aria-hidden="true" className="relative h-3 w-full min-w-20 bg-raised sm:min-w-30">
          <div
            data-testid="waterfall-fill"
            data-waterfall-bar={bar.field}
            className={`absolute inset-y-0 min-w-0.5 ${shape}${motion}`}
            style={{
              left: `${toPercent(bar.startMs ?? 0, scaleMs)}%`,
              width: `${toPercent(bar.valueMs, scaleMs)}%`,
            }}
          />
        </div>
      </td>
    </tr>
  );
}

export function WaterfallTable({ waterfall, reducedMotion }: { readonly waterfall: TurnWaterfall; readonly reducedMotion: boolean }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse">
        <caption className="sr-only">Stage times of turn {waterfall.turnId}</caption>
        <thead>
          <tr className="font-mono text-xs text-muted">
            <th scope="col" className="pb-1 pr-3 text-left font-normal">
              Stage
            </th>
            <th scope="col" className="hidden pb-1 pr-3 text-right font-normal sm:table-cell">
              Start
            </th>
            <th scope="col" className="pb-1 pr-3 text-right font-normal">
              Time
            </th>
            <td aria-hidden="true" className="pb-1">
              {/* A phone has no room for both ends of the axis. The bars start at 0. */}
              <div className="flex justify-end tabular-nums whitespace-nowrap sm:justify-between">
                <span className="hidden sm:inline">{formatMs(0)}</span>
                <span>{formatMs(waterfall.scaleMs)}</span>
              </div>
            </td>
          </tr>
        </thead>
        <tbody>
          {waterfall.bars.map((bar) => (
            <WaterfallRow
              key={bar.stage}
              bar={bar}
              scaleMs={waterfall.scaleMs}
              reducedMotion={reducedMotion}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function WaterfallTurn({ event, reducedMotion }: WaterfallTurnProps) {
  const waterfall = buildTurnWaterfall(event);
  return (
    <article
      data-testid="waterfall-turn"
      data-waterfall-turn={waterfall.turnId}
      data-turn-id={waterfall.turnId}
      data-outcome={waterfall.outcome}
      data-interrupted={waterfall.interrupted ? "true" : "false"}
      className="space-y-3"
    >
      <header className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <div className="flex flex-wrap items-baseline gap-2">
          <h3 data-testid="waterfall-turn-title" className="text-sm font-semibold text-text">
            Turn {waterfall.turnId}
          </h3>
          <span
            data-testid="waterfall-outcome"
            className="rounded-pill border border-line px-2 py-0.5 font-mono text-xs text-muted"
          >
            {waterfall.outcome}
          </span>
          {waterfall.llmProvider !== null && (
            <span data-testid="waterfall-provider" className="font-mono text-xs text-muted">
              {waterfall.llmProvider}
            </span>
          )}
        </div>
        {event.total_ms !== null && (
          <p className="flex items-baseline gap-2">
            <span className="text-xs text-muted">To first audio</span>
            <span data-testid="waterfall-total" className="font-mono text-lg font-semibold text-text tabular-nums">
              {formatMs(event.total_ms)}
            </span>
          </p>
        )}
      </header>
      {waterfall.bars.length > 0 ? (
        <WaterfallTable waterfall={waterfall} reducedMotion={reducedMotion} />
      ) : (
        <p data-testid="waterfall-empty" className="text-sm text-muted">
          No stage times
        </p>
      )}
    </article>
  );
}

/**
 * The live latency waterfall of the call screen: one chart of stage bars for each turn.
 * Design pass: dataviz.
 *
 * - The only data is the turn_metrics events. The component computes no stage time:
 *   each bar comes from buildTurnWaterfall, each time text from formatMs and each
 *   position from toPercent, on the scale of its own turn.
 * - One series colour (the accent) for the stages. The total bar takes the neutral muted step.
 *   The shape tells the bars apart: a solid bar has a start on the time axis, an outlined
 *   bar gives only the length of a stage. The bars have square ends, so a short bar is not a dot.
 * - Each value is text in a table (the row label, the start and the time). The track and
 *   the fill are aria-hidden, so a screen reader reads the table only.
 * - The latest turn is first. The earlier turns are in a closed details element.
 * - The only motion is the CSS class waterfall-grow, and only when reduced motion is off.
 */
export function LatencyWaterfall({ turns }: LatencyWaterfallProps) {
  const reducedMotion = usePrefersReducedMotion();
  if (turns.length === 0) {
    return null;
  }
  const newestFirst = [...turns].reverse();
  const [latest, ...earlier] = newestFirst as [TurnMetricsEvent, ...TurnMetricsEvent[]];
  return (
    <section
      data-testid="latency-waterfall"
      aria-labelledby="latency-waterfall-heading"
      data-reduced-motion={reducedMotion ? "true" : "false"}
      className="w-full space-y-4 rounded-lg border border-line bg-surface p-5 shadow-raised"
    >
      <div className="space-y-2">
        <h2 id="latency-waterfall-heading" className="font-mono text-xs text-muted">
          Latency waterfall
        </h2>
        <p data-testid="waterfall-legend" className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
          <span>Time 0 is the end of your speech, on the server clock.</span>{" "}
          <span className="inline-flex items-center gap-2">
            <span aria-hidden="true" className="inline-block h-3 w-4 shrink-0 bg-accent" />
            <span>A solid bar shows when a stage ran.</span>
          </span>{" "}
          <span className="inline-flex items-center gap-2">
            <span aria-hidden="true" className="inline-block h-3 w-4 shrink-0 border border-accent" />
            <span>An outlined bar shows only how long a stage took.</span>
          </span>
        </p>
      </div>
      <WaterfallTurn key={`${latest.turn_id}-latest`} event={latest} reducedMotion={reducedMotion} />
      {earlier.length > 0 && (
        <details data-testid="waterfall-earlier" className="border-t border-line pt-4">
          <summary className="cursor-pointer font-mono text-xs text-muted hover:text-text">Earlier turns ({earlier.length})</summary>
          <div className="mt-4 space-y-6">
            {earlier.map((event, index) => (
              // The key uses the arrival index, not the index in this list. Thus a new turn does not
              // change the key of an earlier turn, and React does not mount it again and replay the motion.
              <WaterfallTurn key={`${event.turn_id}-${earlier.length - 1 - index}`} event={event} reducedMotion={reducedMotion} />
            ))}
          </div>
        </details>
      )}
    </section>
  );
}
