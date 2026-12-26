/**
 * The replay control of the call inspector. The caller file and the agent file are 2 audio
 * elements with 2 time lines, so seekAndPlay plays only one of them at a time. If a turn has
 * agent_at_mic_ms, playTurnTimeline plays the 2 files of the turn on one time line.
 */
import type { TurnTimeline } from "./turn-timeline.js";

/** The part of an audio element that the replay control uses. A test can give a plain object. */
export interface ReplayMedia {
  currentTime: number;
  play(): Promise<void> | void;
  pause(): void;
}

/**
 * Goes to an offset of one audio element and plays it. If other is not null, it stops first.
 * A start before 0 gives 0. If the browser refuses to play (for example the autoplay rule),
 * the rejected promise is caught, so no unhandled rejection occurs.
 */
export function seekAndPlay(target: ReplayMedia, other: ReplayMedia | null, startMs: number): void {
  if (other !== null) {
    other.pause();
  }
  target.currentTime = Math.max(0, startMs) / 1000;
  const result = target.play();
  if (result !== undefined) {
    void result.catch(() => undefined);
  }
}

/** Plays a target and catches a rejected promise of play(), so no unhandled rejection occurs. */
function playQuietly(target: ReplayMedia): void {
  const result = target.play();
  if (result !== undefined) {
    void result.catch(() => undefined);
  }
}

/**
 * Plays the 2 files of a turn on one time line. It stops both players, plays the caller file
 * from micStartMs, starts the agent file at agentStartMs after agentDelayMs, and pauses the
 * agent file at the played end (agentStopMs). The caller file plays on. The returned function
 * clears the pending timers; it does not pause a player.
 */
export function playTurnTimeline(mic: ReplayMedia, agent: ReplayMedia, timeline: TurnTimeline): () => void {
  agent.pause();
  mic.pause();
  mic.currentTime = Math.max(0, timeline.micStartMs) / 1000;
  playQuietly(mic);
  const delayMs = Math.max(0, timeline.agentDelayMs);
  const playMs = Math.max(0, timeline.agentStopMs - timeline.agentStartMs);
  const start = globalThis.setTimeout(() => {
    agent.currentTime = Math.max(0, timeline.agentStartMs) / 1000;
    playQuietly(agent);
  }, delayMs);
  const stop = globalThis.setTimeout(() => {
    agent.pause();
  }, delayMs + playMs);
  return () => {
    globalThis.clearTimeout(start);
    globalThis.clearTimeout(stop);
  };
}
