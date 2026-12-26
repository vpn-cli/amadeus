/**
 * One time line for the 2 audio files of a turn. The caller file (mic) and the agent file
 * have separate time lines. The optional field agent_at_mic_ms of a turn gives the position
 * in the caller file (ms) where the recorder accepted the first agent frame of the turn.
 * With it, the replay can play the caller file from the turn start and start the agent file
 * at its place. This module is pure: no DOM and no timer.
 */
import type { CallRecordManifest } from "./call-record.js";

/** The offsets of one turn on the time line of the caller file, in milliseconds. */
export interface TurnTimeline {
  readonly turnId: number;
  /** The position in the caller file where the replay starts. */
  readonly micStartMs: number;
  /** agent_at_mic_ms: the position in the caller file where the agent audio starts. */
  readonly agentAtMicMs: number;
  /** The start of the agent audio of the turn in the agent file. */
  readonly agentStartMs: number;
  /** The end of the agent audio that the caller heard, in the agent file. */
  readonly agentStopMs: number;
  /** The time from the replay start to the agent start: agentAtMicMs - micStartMs. */
  readonly agentDelayMs: number;
}

/**
 * Gives the one time line of a turn, or null. It gives null if the record has no entry for the
 * turn ID, if the turn has no agent audio, or if agent_at_mic_ms is absent or null (an old file).
 * If the ID occurs 2 times, the first entry wins. agentStopMs is the played end, and it is not
 * more than the end of the agent range.
 */
export function buildTurnTimeline(manifest: CallRecordManifest, turnId: number): TurnTimeline | null {
  const entry = manifest.turns.find((turn) => turn.turn_id === turnId);
  if (entry === undefined || entry.agent === null) {
    return null;
  }
  const at = entry.agent_at_mic_ms;
  if (typeof at !== "number") {
    return null;
  }
  const micStartMs = entry.mic === null ? at : Math.min(entry.mic.start_ms, at);
  const agentStartMs = entry.agent.start_ms;
  const agentStopMs =
    entry.played_ms === null
      ? entry.agent.end_ms
      : agentStartMs + Math.min(entry.played_ms, entry.agent.end_ms - agentStartMs);
  return {
    turnId: entry.turn_id,
    micStartMs,
    agentAtMicMs: at,
    agentStartMs,
    agentStopMs,
    agentDelayMs: at - micStartMs,
  };
}
