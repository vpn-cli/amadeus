/**
 * The replay control of the call inspector. The caller file and the agent file are 2 audio
 * elements with 2 time lines, so only one of them plays at a time.
 */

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
