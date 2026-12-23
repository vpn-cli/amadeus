import { VirtualClock } from "@amadeus/server/src/runtime/clock.js";

/**
 * The clock of an eval run.
 *
 * - `now()` is virtual time in milliseconds. The timers of the session use it.
 * - `wallNow()` is a wall time that does not move with `now()`. The runner sets it for each turn.
 *
 * The system prompt holds the local time to the minute. With a fixed wall time for each turn, a
 * record run and a replay run send equal LLM requests, although their virtual times are different.
 */
export class EvalClock extends VirtualClock {
  #wallNowMs: number;

  /** `wallNowMs` is the first wall time, in milliseconds from the Unix epoch. */
  constructor(wallNowMs: number) {
    super(0, wallNowMs);
    this.#wallNowMs = wallNowMs;
  }

  override wallNow(): number {
    return this.#wallNowMs;
  }

  setWallNow(wallNowMs: number): void {
    this.#wallNowMs = wallNowMs;
  }
}
