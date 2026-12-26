import type { RefObject } from "react";
import { eyebrow, panel } from "../components/ui.js";
import type { CallRecordManifest } from "./call-record.js";
import { formatClock } from "./format.js";

export interface CallReplayProps {
  readonly manifest: CallRecordManifest;
  /** The object URL of the caller file, or null if the server has no caller file. */
  readonly micUrl: string | null;
  /** The object URL of the agent file, or null if the server has no agent file. */
  readonly agentUrl: string | null;
  readonly micRef: RefObject<HTMLAudioElement | null>;
  readonly agentRef: RefObject<HTMLAudioElement | null>;
}

function statusText(manifest: CallRecordManifest): string {
  if (manifest.status === "complete") {
    return "complete";
  }
  return manifest.stop_reason === null ? "truncated" : `truncated (${manifest.stop_reason})`;
}

/** True if a turn of the record has a number agent_at_mic_ms (a file with one time line). */
function hasOneTimeLine(manifest: CallRecordManifest): boolean {
  return manifest.turns.some((turn) => typeof turn.agent_at_mic_ms === "number");
}

interface TrackProps {
  readonly label: string;
  readonly audioLabel: string;
  readonly testId: "mic" | "agent";
  readonly url: string | null;
  readonly durationMs: number;
  readonly audioRef: RefObject<HTMLAudioElement | null>;
  readonly missing: string;
}

function Track({ label, audioLabel, testId, url, durationMs, audioRef, missing }: TrackProps) {
  return (
    <div className="space-y-2">
      <p className="flex items-baseline justify-between gap-3 text-sm">
        <span className="font-medium text-text">{label}</span>
        <span data-testid={`replay-${testId}-duration`} className="font-mono text-xs text-muted tabular-nums">
          {formatClock(durationMs)}
        </span>
      </p>
      {url === null ? (
        <p className="text-xs text-muted">{missing}</p>
      ) : (
        <audio
          ref={audioRef}
          data-testid={`replay-audio-${testId}`}
          src={url}
          controls
          preload="metadata"
          aria-label={audioLabel}
          className="w-full"
        />
      )}
    </div>
  );
}

/**
 * The 2 players of the audio record of one call: the caller file (16 kHz) and the agent
 * file (24 kHz). They have 2 time lines, so a single-file button plays one of them at a time.
 * If the record has agent_at_mic_ms, a turn button can play the 2 files on one time line.
 */
export function CallReplay({ manifest, micUrl, agentUrl, micRef, agentRef }: CallReplayProps) {
  return (
    <section
      data-testid="call-replay"
      aria-labelledby="call-replay-heading"
      className={`${panel} space-y-4 p-5 lg:sticky lg:top-20 lg:z-10`}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id="call-replay-heading" className={eyebrow}>
          Call audio
        </h2>
        <p className="flex items-baseline gap-2 text-xs text-muted">
          <span>Record</span>
          <span
            data-testid="replay-status"
            className="rounded-pill border border-line px-2 py-0.5 font-mono text-xs text-text"
          >
            {statusText(manifest)}
          </span>
        </p>
      </div>
      <div className="grid gap-5 md:grid-cols-2">
        <Track
          label="Caller"
          audioLabel="Caller audio"
          testId="mic"
          url={micUrl}
          durationMs={manifest.mic.duration_ms}
          audioRef={micRef}
          missing="The record has no caller file."
        />
        <Track
          label="Agent"
          audioLabel="Agent audio"
          testId="agent"
          url={agentUrl}
          durationMs={manifest.agent.duration_ms}
          audioRef={agentRef}
          missing="The record has no agent file."
        />
      </div>
      <p className="text-xs text-muted">
        {hasOneTimeLine(manifest)
          ? "The 2 files have separate time lines. The button Play the turn on one time line plays the 2 files of a turn together."
          : "The 2 files have separate time lines. The buttons of a turn play its part of one file."}
      </p>
    </section>
  );
}
