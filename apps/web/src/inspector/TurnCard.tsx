import type { ReactNode } from "react";
import type { TranscriptToolCall } from "@amadeus/protocol";
import { WaterfallTable } from "../components/LatencyWaterfall.js";
import { buttonQuiet } from "../components/ui.js";
import { formatMs } from "../waterfall/turn-waterfall.js";
import type { TurnReplay } from "./call-record.js";
import type { InspectorTurn } from "./call-turns.js";
import { formatClock, formatJson } from "./format.js";
import type { TurnTimeline } from "./turn-timeline.js";

export interface TurnCardProps {
  readonly turn: InspectorTurn;
  /** The audio offsets of the turn, or null if the record is not ready or has no entry for the turn. */
  readonly replay: TurnReplay | null;
  /** True if the page has the caller file. */
  readonly canPlayMic: boolean;
  /** True if the page has the agent file. */
  readonly canPlayAgent: boolean;
  readonly onPlay: (file: "mic" | "agent", startMs: number) => void;
  /** The one time line of the 2 files of the turn, or null (no agent_at_mic_ms, or no record). */
  readonly timeline: TurnTimeline | null;
  readonly onPlayTimeline: (timeline: TurnTimeline) => void;
  /** The error list of the turn. The page makes it, so the turn errors and the call errors look the same. */
  readonly errorList: ReactNode;
}

const pill = "rounded-pill border px-2 py-0.5 font-mono text-xs";
const label = "text-xs text-muted";
/** The replay buttons stay quiet: they are chrome, and the stage times carry the colour of the turn. */
const replayButton = `${buttonQuiet} border border-line`;

function ToolCall({ call }: { readonly call: TranscriptToolCall }) {
  return (
    <li
      data-testid="inspector-tool-call"
      data-ok={call.ok ? "true" : "false"}
      className="space-y-2 rounded-md border border-line p-3"
    >
      <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span data-testid="tool-name" className="font-mono text-sm text-text">
          {call.name}
        </span>
        <span
          data-testid="tool-ok"
          className={`${pill} ${call.ok ? "border-line text-muted" : "border-error text-error"}`}
        >
          {call.ok ? "ok" : "failed"}
        </span>
        <span data-testid="tool-duration" className="ml-auto font-mono text-xs text-muted tabular-nums">
          {formatMs(call.duration_ms)}
        </span>
      </p>
      <div className="space-y-1">
        <p className={label}>Arguments</p>
        <pre
          data-testid="tool-args"
          className="overflow-x-auto rounded-sm bg-raised p-3 font-mono text-xs text-text"
        >
          {formatJson(call.args)}
        </pre>
      </div>
      <div className="space-y-1">
        <p className={label}>Result</p>
        <pre
          data-testid="tool-result"
          className="overflow-x-auto rounded-sm bg-raised p-3 font-mono text-xs text-text"
        >
          {formatJson(call.result)}
        </pre>
      </div>
    </li>
  );
}

function Timeline({ turn }: { readonly turn: InspectorTurn }) {
  const { waterfall } = turn;
  let body: ReactNode;
  if (waterfall === null) {
    body = (
      <p data-testid="inspector-timeline-none" className="text-sm text-muted">
        No stored metrics
      </p>
    );
  } else if (waterfall.bars.length === 0) {
    body = (
      <p data-testid="inspector-timeline-empty" className="text-sm text-muted">
        No stage times
      </p>
    );
  } else {
    body = <WaterfallTable waterfall={waterfall} reducedMotion />;
  }
  return (
    <div data-testid="inspector-timeline" className="space-y-2">
      <h4 className={label}>Stage times, from the end of the caller speech</h4>
      {body}
    </div>
  );
}

interface ReplayButtonsProps {
  readonly turn: InspectorTurn;
  readonly replay: TurnReplay;
  readonly canPlayMic: boolean;
  readonly canPlayAgent: boolean;
  readonly onPlay: (file: "mic" | "agent", startMs: number) => void;
  readonly timeline: TurnTimeline | null;
  readonly onPlayTimeline: (timeline: TurnTimeline) => void;
}

function ReplayButtons({ turn, replay, canPlayMic, canPlayAgent, onPlay, timeline, onPlayTimeline }: ReplayButtonsProps) {
  const mic = canPlayMic ? replay.mic : null;
  const agent = canPlayAgent ? replay.agent : null;
  const playedEndMs = turn.interrupted && replay.agent !== null ? replay.agent.playedEndMs : null;
  const both = timeline !== null && canPlayMic && canPlayAgent ? timeline : null;
  if (mic === null && agent === null && playedEndMs === null && both === null) {
    return null;
  }
  return (
    <div className="space-y-2">
      <h4 className={label}>Replay</h4>
      {mic !== null && (
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <button
            type="button"
            data-testid="replay-turn-mic"
            aria-label={`Play caller audio of turn ${turn.turnId}`}
            onClick={() => {
              onPlay("mic", mic.startMs);
            }}
            className={replayButton}
          >
            Play caller audio
          </button>
          <span data-testid="replay-mic-range" className="font-mono text-xs text-muted tabular-nums">
            {`${formatClock(mic.startMs)} to ${formatClock(mic.endMs)}`}
          </span>
        </p>
      )}
      {agent !== null && (
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <button
            type="button"
            data-testid="replay-turn-agent"
            aria-label={`Play agent audio of turn ${turn.turnId}`}
            onClick={() => {
              onPlay("agent", agent.startMs);
            }}
            className={replayButton}
          >
            Play agent audio
          </button>
          <span data-testid="replay-agent-range" className="font-mono text-xs text-muted tabular-nums">
            {`${formatClock(agent.startMs)} to ${formatClock(agent.endMs)}`}
          </span>
        </p>
      )}
      {both !== null && (
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <button
            type="button"
            data-testid="replay-turn-both"
            aria-label={`Play caller and agent audio of turn ${turn.turnId} on one time line`}
            onClick={() => {
              onPlayTimeline(both);
            }}
            className={replayButton}
          >
            Play the turn on one time line
          </button>
          <span data-testid="replay-both-start" className="font-mono text-xs text-muted tabular-nums">
            {`Agent starts at ${formatClock(both.micStartMs + both.agentDelayMs)} in the caller file`}
          </span>
        </p>
      )}
      {playedEndMs !== null && (
        <p data-testid="replay-played-end" className="text-xs text-muted">
          {`The caller heard the agent file up to ${formatClock(playedEndMs)}.`}
        </p>
      )}
    </div>
  );
}

/**
 * One turn of the call inspector: what the caller and the agent said, the tool calls,
 * the errors, the stage times and the replay buttons. Each value is text.
 */
export function TurnCard({
  turn,
  replay,
  canPlayMic,
  canPlayAgent,
  onPlay,
  timeline,
  onPlayTimeline,
  errorList,
}: TurnCardProps) {
  const { metrics, user, agent } = turn;
  const outcome = metrics?.outcome ?? "unknown";
  const failed = outcome === "failed";
  const titleId = `inspector-turn-${turn.turnId}`;
  return (
    <article
      data-testid="inspector-turn"
      data-turn-id={turn.turnId}
      data-outcome={outcome}
      data-interrupted={turn.interrupted ? "true" : "false"}
      aria-labelledby={titleId}
      className="space-y-5 border-l border-line pl-5 sm:pl-6"
    >
      <header className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h3 id={titleId} data-testid="inspector-turn-title" className="text-lg font-medium text-text">
            {`Turn ${turn.turnId}`}
          </h3>
          <span
            data-testid="inspector-outcome"
            className={failed ? `${pill} border-error text-error` : "font-mono text-xs text-muted"}
          >
            {outcome}
          </span>
          {turn.interrupted && (
            <span data-testid="inspector-interrupted-badge" className={`${pill} border-line text-text`}>
              Interrupted
            </span>
          )}
          {metrics !== null && metrics.llm_provider !== null && (
            <span data-testid="inspector-provider" className="font-mono text-xs text-muted">
              {metrics.llm_provider}
            </span>
          )}
        </div>
        {metrics !== null && metrics.total_ms !== null && (
          <p className="flex items-baseline gap-2">
            <span className={label}>To first audio</span>
            <span data-testid="inspector-total" className="font-mono text-lg font-medium text-text tabular-nums">
              {formatMs(metrics.total_ms)}
            </span>
          </p>
        )}
      </header>

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="min-w-0 space-y-5">
          <dl className="space-y-3">
            <div className="space-y-1">
              <dt className={label}>Caller</dt>
              <dd
                data-testid="inspector-user-text"
                className={`max-w-prose text-base ${user === null ? "text-muted" : "text-text"}`}
              >
                {user === null ? "No user text" : user.text}
              </dd>
            </div>
            <div className="space-y-1">
              <dt className={label}>{agent?.kind === "clip" ? "Agent, fixed clip" : "Agent"}</dt>
              <dd
                data-testid="inspector-agent-text"
                data-kind={agent === null ? "none" : agent.kind}
                className={`max-w-prose text-base ${agent === null ? "text-muted" : "text-text"}`}
              >
                {agent === null ? "No agent text" : agent.text}
              </dd>
            </div>
          </dl>

          {turn.interrupted && agent !== null && (
            <div data-testid="inspector-heard" className="space-y-2 rounded-md bg-raised p-4">
              <p className="flex flex-wrap items-baseline gap-2">
                <span className={label}>Heard before the barge-in</span>
                {agent.heard_estimated && (
                  <span data-testid="inspector-heard-estimated" className={`${pill} border-line text-muted`}>
                    estimated
                  </span>
                )}
              </p>
              <p data-testid="inspector-spoken-text" className="max-w-prose text-base text-text">
                {agent.spoken_text ?? "not stored"}
              </p>
              <p className="flex items-baseline gap-2">
                <span className={label}>Played</span>
                <span data-testid="inspector-played-ms" className="font-mono text-xs text-text tabular-nums">
                  {agent.played_ms === null ? "not stored" : formatMs(agent.played_ms)}
                </span>
              </p>
            </div>
          )}

          {turn.toolCalls.length > 0 && (
            <div className="space-y-2">
              <h4 className={label}>{`Tool calls (${turn.toolCalls.length})`}</h4>
              <ol className="space-y-3">
                {turn.toolCalls.map((call, index) => (
                  <ToolCall key={`${call.name}-${index}`} call={call} />
                ))}
              </ol>
            </div>
          )}

          {turn.errors.length > 0 && (
            <div className="space-y-2">
              <h4 className={label}>{`Errors (${turn.errors.length})`}</h4>
              {errorList}
            </div>
          )}
        </div>

        <div className="min-w-0 space-y-5">
          <Timeline turn={turn} />
          {replay !== null && (
            <ReplayButtons
              turn={turn}
              replay={replay}
              canPlayMic={canPlayMic}
              canPlayAgent={canPlayAgent}
              onPlay={onPlay}
              timeline={timeline}
              onPlayTimeline={onPlayTimeline}
            />
          )}
        </div>
      </div>
    </article>
  );
}
